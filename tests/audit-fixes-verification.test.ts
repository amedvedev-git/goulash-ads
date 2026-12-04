import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createAnalyticsService } from '../src/analytics.ts';
import { emptyCampaign } from '../src/campaign.ts';
import type { CampaignCatalogItem } from '../src/campaign-catalog.ts';
import { openDatabase } from '../src/database.ts';
import { renderHistory } from '../src/operations-page.ts';
import { renderOverview } from '../src/overview-page.ts';
import { resolveAiConfig } from '../src/phrase-intelligence.ts';
import { createApp } from '../src/server.ts';
import { faviconSvg } from '../src/ui-icons.ts';
import { styles, stylesHash } from '../src/ui-style.ts';
import { e3Fixture } from './fixtures/e3.ts';
import { pilotBrowser } from './fixtures/pilot-browser.ts';

// --- Дефекты (красные до исправления продукта) ---

test('DEFECT-1: resolveAiConfig должен отклонять trailing dot, одноуровневые и зарезервированные локальные хосты, пустой #', () => {
  for (const bypassUrl of [
    'https://localhost./v1/chat',
    'https://LOCALHOST./v1/chat',
    'https://sub.localhost./v1/chat',
    'https://localhost\u3002/v1/chat',
    'https://metadata.google.internal./computeMetadata/v1/',
    'https://service.local./v1/chat',
    'https://localhost.localdomain/v1/chat',
    'https://router.home.arpa/v1/chat',
    'https://instance-data/latest/meta-data',
    'https://metadata/v1/chat',
    'https://redis:6379/v1/chat',
    'https://./v1/chat',
    'https://../v1/chat',
    'https://127.0.0.1../v1/chat',
    'https://api.deepseek.com/chat/completions#',
  ]) {
    assert.throws(
      () => resolveAiConfig({ GOULASH_AI_ENDPOINT: bypassUrl }),
      /GOULASH_AI_ENDPOINT/,
      `Ожидался отказ для ${bypassUrl}`,
    );
  }
});

test('DEFECT-2: analytics.ts — автовыбор единственной кампании при устаревшей Метрике и согласованность view()/refresh()', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'goulash-adv-analytics-'));
  const x = await e3Fixture(dir);
  t.after(() => {
    x.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 2a: Метрика в сохранённых настройках устарела/провайдер отсутствует (canRefresh.metrika_site === false),
  // единственная подтверждённая кампания должна автовыбираться.
  const s0 = x.db.readAnalyticsSettings(x.owner);
  x.db.saveAnalyticsSettings(x.owner, {
    ...s0,
    metrikaEnabled: true,
    metrikaConfigId: 'stale-config',
    counter: { id: '11001001', name: 'Site', domain: 'example.com', mirrors: [], goals: [{ id: '21001001', name: 'Order', type: 'action' }] },
    goalId: '21001001',
  }, s0.revision);
  const noMetrika = createAnalyticsService(x.db, o => x.manager.resolve(o), undefined);
  const vStale = noMetrika.view(x.owner);
  assert.equal(vStale.canRefresh.metrika_site, false);
  assert.ok(vStale.settings.directRunId, 'При недоступном metrika_site единственная кампания должна автовыбираться');

  // 2b: Без Метрики view() автовыбирает кампанию и разрешает direct_reports — refresh() должен использовать тот же автовыбор.
  const s1 = x.db.readAnalyticsSettings(x.owner);
  x.db.saveAnalyticsSettings(x.owner, { ...s1, metrikaEnabled: false, counter: undefined, goalId: undefined }, s1.revision);
  const vAuto = noMetrika.view(x.owner);
  assert.equal(vAuto.canRefresh.direct_reports, true);
  assert.ok(vAuto.settings.directRunId);
  const report = await noMetrika.refresh(x.owner, 'direct_reports');
  assert.equal(report.status, 'ready');
});

test('DEFECT-3: ui-client.js — legacy-форма кампании с пустым emptyCampaign (period="7") не должна запрашивать confirm на «Заполнить тестовым примером»', () => {
  const script = readFileSync(new URL('../src/assets/ui-client.js', import.meta.url), 'utf8');
  let confirms = 0;
  let prevented = false;
  const controls: Record<string, { value: string }> = {
    description: { value: emptyCampaign.description },
    url: { value: emptyCampaign.url },
    region: { value: emptyCampaign.region },
    budget: { value: emptyCampaign.budget },
    period: { value: emptyCampaign.period }, // '7' по умолчанию в emptyCampaign
    title: { value: '' },
    adText: { value: '' },
    revision: { value: '0' },
  };
  const listeners = new Map<string, (e: any) => void>();
  const form = {
    dataset: { step: '1', scope: 'local', dirty: '0', restore: '0', saved: '0', resumeAction: '/campaign/resume' },
    elements: { ...controls, namedItem: (name: string) => controls[name] },
    addEventListener: (name: string, fn: (e: any) => void) => listeners.set(name, fn),
    querySelectorAll: () => [],
    setAttribute() {},
  };
  const nodes: Record<string, unknown> = {
    '#campaign-form': form,
    '#recovery': { hidden: true },
    '#save-state': { textContent: '', classList: { toggle() {} } },
    '#local-recovery-note': { textContent: '' },
  };
  runInNewContext(script, {
    document: { addEventListener() {}, querySelector: (s: string) => nodes[s], querySelectorAll: () => [] },
    window: { addEventListener() {}, confirm: () => { confirms++; return false; } },
    URL,
    location: { href: 'http://localhost/campaigns' },
    queueMicrotask: (fn: () => void) => fn(),
    history: { replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  listeners.get('submit')!({
    submitter: { dataset: { operation: 'example' }, setAttribute() {} },
    preventDefault() { prevented = true; },
  });
  assert.deepEqual({ confirms, prevented }, { confirms: 0, prevented: false });
});

// --- Регрессионные гарды (зелёные; закрывают выжившие мутанты M3/M4/M5 и pilot-browser) ---

test('GUARD-M3: analytics.ts — без Метрики и без сохранённого directRunId view() автовыбирает ровно одну подтверждённую кампанию', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'goulash-guard-analytics-'));
  const x = await e3Fixture(dir);
  t.after(() => {
    x.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const svc = createAnalyticsService(x.db, o => x.manager.resolve(o), undefined);
  const run = x.db.readDirectRuns(x.owner)[0];
  const view = svc.view(x.owner);
  assert.equal(view.settings.directRunId, run.planId);
  assert.equal(view.canRefresh.direct_reports, true);
});

test('GUARD-M4: overview-page.ts — стадия plan не дублирует карточку «Требуется действие», а priority < 3 рендерится с экранированием', () => {
  const planItem: CampaignCatalogItem = {
    id: 'plan-1', title: 'Черновик плана', stage: 'plan', state: 'draft', needsReview: false,
    region: 'Пермь', budget: '7000', period: '7', budgetSource: 'draft',
    conditionsChanged: false, lastActivity: '2026-12-01T10:00:00Z',
  };
  const planHtml = renderOverview([planItem]);
  assert.doesNotMatch(planHtml, /id="overview-attention"/);

  const reviewItem: CampaignCatalogItem = {
    ...planItem, id: 'rev-1', stage: 'created', needsReview: true,
  };
  const reviewHtml = renderOverview([reviewItem]);
  assert.match(reviewHtml, /id="overview-attention">Требуется действие<\/h2>/);
  assert.match(reviewHtml, /Последняя операция требует сверки/);
});

test('GUARD-M5: operations-page.ts — пустая /history скрывает нулевые фильтры и оставляет ровно одну ссылку на учебный пример', t => {
  const dir = mkdtempSync(join(tmpdir(), 'goulash-guard-history-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const html = renderHistory(db.operationsView('local'));
  assert.doesNotMatch(html, /class="history-filters"/);
  assert.equal((html.match(/href="\/results#demo"/g) ?? []).length, 1);
  assert.match(html, /История пока пуста/);
});

test('GUARD-HTTP: /assets/app.css?v=wrong -> no-cache, /assets/favicon.svg headers, pilot-browser + localPreview.formPrefix', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'goulash-guard-http-'));
  const pb = await pilotBrowser(join(dir, 'training'), { directory: join(dir, 'live'), clientId: 'cid', clientSecret: 'csec' });
  await new Promise<void>(resolve => pb.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    pb.server.closeAllConnections();
    await new Promise<void>(resolve => pb.server.close(() => resolve()));
    pb.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { port } = pb.server.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;

  const wrongHash = await fetch(`${origin}/assets/app.css?v=00000000`);
  assert.equal(wrongHash.status, 200);
  assert.equal(wrongHash.headers.get('cache-control'), 'no-cache');
  assert.equal(wrongHash.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await wrongHash.text(), styles);

  const svgFav = await fetch(`${origin}/assets/favicon.svg`);
  assert.equal(svgFav.status, 200);
  assert.equal(svgFav.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(svgFav.headers.get('cache-control'), 'public, max-age=86400');
  assert.equal(svgFav.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await svgFav.text(), faviconSvg);

  // localPreview.formPrefix не ломает инлайн-<style> и /pilot?ad=...
  const login = await fetch(`${origin}/fixture-login/a?return=pilot`, { redirect: 'manual' });
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const pilotRes = await fetch(`${origin}${login.headers.get('location')}`, { headers: { cookie } });
  assert.equal(pilotRes.status, 200);
  const pilotHtml = await pilotRes.text();
  assert.ok(pilotHtml.includes(`<style>${styles}</style>`));
  assert.doesNotMatch(pilotHtml, /<link rel="stylesheet" href="\/assets\/app\.css/);
  assert.match(pilotHtml, /action="\/_preview\/training\//);
  assert.doesNotMatch(pilotHtml, /class="campaign-workspace"/);
  assert.equal((pilotHtml.match(/<h1\b/g) ?? []).length, 1);
});
