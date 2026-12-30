import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, unlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const source = join(homedir(), '.pi/agent');
const agent = join(root, 'pi-agent');
const extensions = join(agent, 'extensions');
const { flash, qwen } = JSON.parse(readFileSync(join(root, 'config/roles.json')));
mkdirSync(extensions, { recursive: true, mode: 0o700 });
for (const name of ['auth.json', 'models-store.json', 'sessions', 'bin', 'trust.json',
  'skills', 'prompts', 'themes', 'AGENTS.md', 'packages', 'plugins']) {
  const original = join(source, name);
  const destination = join(agent, name);
  if (existsSync(original) && !existsSync(destination)) symlinkSync(original, destination);
}
const shared = join(source, 'extensions');
for (const name of existsSync(shared) ? readdirSync(shared) : []) {
  const destination = join(extensions, name);
  if (!existsSync(destination)) symlinkSync(join(source, 'extensions', name), destination);
}
for (const name of ['delegation.ts', 'research.ts']) {
  const link = join(extensions, 'local-' + (name === 'delegation.ts' ? 'qwen-' : '') + name);
  if (existsSync(link)) continue;
  // Migrate only a broken link made by the previous layout.
  try {
    if (readlinkSync(link) === join(root, name)) unlinkSync(link);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  symlinkSync(join(root, 'src', name), link);
}
function config(name) {
  const path = join(source, name);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}
const models = config('models.json');
models.providers ??= {};
for (const [key, value] of Object.entries(models.providers)) {
  if (!Array.isArray(value.models)) continue;
  if (!value.models.length) delete models.providers[key];
}
models.providers['pi-local'] = {
  baseUrl: 'http://127.0.0.1:30143/v1', apiKey: 'local-loopback',
  api: 'openai-completions',
  compat: { supportsStore: false, supportsDeveloperRole: false, supportsUsageInStreaming: false,
    supportsReasoningEffort: true, thinkingFormat: 'qwen',
    maxTokensField: 'max_tokens', sendSessionAffinityHeaders: true },
  models: [{
    id: 'flash', name: 'Qwen3.8 Flash-Next · 本地', reasoning: true, input: ['text'],
    contextWindow: flash.context, maxTokens: flash.output,
    thinkingLevelMap: { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }],
};
const localModels = join(agent, 'models.json');
// Retain providers added from this browser between starts too.
if (existsSync(localModels)) {
  for (const [key, value] of Object.entries(JSON.parse(readFileSync(localModels)).providers)) {
    if (Object.hasOwn(models.providers, key)) continue;
    models.providers[key] = value;
  }
}
const settings = config('settings.json');
Object.assign(settings, { defaultProvider: 'pi-local', defaultModel: 'flash', defaultThinkingLevel: 'medium' });
settings.compaction ??= {};
settings.compaction.modelOverrides ??= {};
// Compact around 128 Ki tokens on the 256 Ki Flash model. This is Pi's
// history threshold, independent of the controller's generation budget.
settings.compaction.modelOverrides['pi-local/flash'] = {
  reserveTokens: Math.max(flash.output, flash.context - 131072), keepRecentTokens: 24000,
};
settings.compaction.modelOverrides['pi-local/qwen'] = { reserveTokens: qwen.output, keepRecentTokens: 24000 };
// Keep private provider limits outside the public model catalogue.
const limits = join(agent, 'limits.json');
if (existsSync(limits)) {
  for (const {provider, id, contextWindow, maxTokens, compaction} of JSON.parse(readFileSync(limits))) {
    if (provider === 'pi-local') continue;
    const model = models.providers[provider]?.models?.find(m => m.id === id);
    if (model) Object.assign(model, {contextWindow, maxTokens});
    if (compaction) settings.compaction.modelOverrides[provider + '/' + id] = compaction;
  }
}
writeFileSync(localModels, JSON.stringify(models, null, 2) + '\n', { mode: 0o600 });
writeFileSync(join(agent, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
