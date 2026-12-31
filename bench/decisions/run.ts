/**
 * Decision benchmark CLI.
 *
 *   bun run bench/decisions/run.ts --providers levanto --n 12 --seed 1
 *
 * Options:
 *   --dataset <path>     JSONL file (default: the 50-row synthetic fixture)
 *   --providers <list>   comma list of levanto, typesafe, cloudflare, openai
 *   --n <count>          items to sample (default 20)
 *   --seed <int>         sampling and bootstrap seed (default 1)
 *   --out <dir>          results folder (default bench/results/<timestamp>)
 *
 * Writes rows.jsonl, manifest.json and report.md, and prints the report.
 * Reads API keys from the environment and never prints them.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { LevantoProvider, LEVANTO_DEFAULT_MODEL } from '../../src/providers/levanto.js';
import { OpenAIProvider, OPENAI_DEFAULT_MODEL } from '../../src/providers/openai.js';
import { TypeSafeProvider } from '../../src/providers/typesafe.js';
import { CloudflareProvider } from '../../src/providers/cloudflare/index.js';
import { CLOUDFLARE_MODELS } from '../../src/types.js';
import {
  parseDataset,
  sampleItems,
  runDecisions,
  scoreProvider,
  buildManifest,
  renderReport,
  type ProviderUnderTest,
  type TermsStatus
} from './lib.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const DEFAULT_DATASET = path.join(ROOT, 'bench/decisions/fixtures/synthetic-support-50.jsonl');

/**
 * Published list prices per million tokens. Left out where the price is not
 * verified, so the report shows cost as unknown instead of guessing.
 * Levanto: from GET /v1/models, sage pricing (input 0.1, output 1.0).
 * OpenAI: from the Decisions guide (uncached input 0.1, output not charged).
 */
const PRICES = {
  levanto: { inputPerMTok: 0.1, outputPerMTok: 1.0 },
  openai: { inputPerMTok: 0.1, outputPerMTok: 0 }
} as const;

/** Terms status per provider. Anything not listed is INTERNAL_ONLY. */
const TERMS: Record<string, TermsStatus> = {};

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key?.startsWith('--')) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${key} needs a value`);
    out[key.slice(2)] = value;
    i++;
  }
  return out;
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function buildProvider(id: string, env: NodeJS.ProcessEnv, model: string | undefined): ProviderUnderTest {
  switch (id) {
    case 'levanto': {
      const requestedModel = model ?? LEVANTO_DEFAULT_MODEL;
      return {
        id,
        provider: new LevantoProvider(need(env, 'LEVANTO_API_KEY'), env.LEVANTO_ENDPOINT, requestedModel),
        price: PRICES.levanto,
        requestedModel
      };
    }
    case 'typesafe': {
      const requestedModel = model ?? 'jev-1.13.0';
      return {
        id,
        provider: new TypeSafeProvider(need(env, 'TYPESAFE_API_KEY'), env.TYPESAFE_ENDPOINT, requestedModel),
        requestedModel
      };
    }
    case 'cloudflare': {
      const requestedModel = model ?? CLOUDFLARE_MODELS.CLEF_FLASH;
      return {
        id,
        provider: new CloudflareProvider({
          apiToken: need(env, 'CLOUDFLARE_API_TOKEN'),
          accountId: need(env, 'CLOUDFLARE_ACCOUNT_ID'),
          model: requestedModel
        }),
        requestedModel
      };
    }
    case 'openai': {
      const requestedModel = model ?? OPENAI_DEFAULT_MODEL;
      return {
        id,
        provider: new OpenAIProvider(need(env, 'OPENAI_API_KEY'), env.OPENAI_ENDPOINT, requestedModel),
        price: PRICES.openai,
        requestedModel
      };
    }
    default:
      throw new Error(`unknown provider "${id}" (expected levanto, typesafe, cloudflare or openai)`);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const datasetPath = args.dataset ? path.resolve(args.dataset) : DEFAULT_DATASET;
  const n = Number(args.n ?? 20);
  const seed = Number(args.seed ?? 1);
  const providerIds = (args.providers ?? 'levanto').split(',').map((s) => s.trim()).filter(Boolean);
  if (!Number.isInteger(n) || n < 1) throw new Error('--n must be a positive integer');
  if (!Number.isInteger(seed)) throw new Error('--seed must be an integer');

  const dataset = parseDataset(path.basename(datasetPath), fs.readFileSync(datasetPath, 'utf8'));
  const items = sampleItems(dataset.items, n, seed);
  const providers = providerIds.map((id) => buildProvider(id, process.env, undefined));

  console.error(`running ${items.length} items x ${providers.length} provider(s), seed ${seed}`);
  const rows = await runDecisions(items, providers);

  const sdkCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim();
  const generatedAt = new Date().toISOString();
  const outDir = path.resolve(
    args.out ?? path.join(ROOT, 'bench/results', generatedAt.replace(/[:.]/g, '-'))
  );
  fs.mkdirSync(outDir, { recursive: true });

  const manifest = buildManifest({
    generatedAt,
    sdkCommit,
    dataset,
    sampledItems: items.length,
    seed,
    providers,
    rows,
    terms: TERMS
  });
  const metrics = providers.map((p) => scoreProvider(rows, p.id, seed));
  const report = renderReport(metrics, manifest);

  fs.writeFileSync(path.join(outDir, 'rows.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'report.md'), report + '\n');

  console.log(report);
  console.error(`\nwrote ${path.relative(ROOT, outDir)}/{rows.jsonl,manifest.json,report.md}`);
}

main().catch((err) => {
  console.error(`bench failed: ${err?.name ?? 'Error'}: ${err?.message ?? err}`);
  process.exit(1);
});
