import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { createPhraseIntelligence, defaultAiEndpoint, defaultAiModel, resolveAiConfig } from '../src/phrase-intelligence.ts';
import { renderCampaignCatalog } from '../src/campaign-catalog.ts';
import type { CampaignCatalogItem } from '../src/campaign-catalog.ts';
import { renderPage } from '../src/page.ts';
import { styles, stylesHash } from '../src/ui-style.ts';
import { faviconSvg } from '../src/ui-icons.ts';
import { money } from '../src/demo.ts';
import { renderOfferEditor } from '../src/offer-editor.ts';
import { renderDirectConnect } from '../src/direct-connect-page.ts';
import { renderConnectionSettings } from '../src/connections-page.ts';
import { openDatabase } from '../src/database.ts';
import { createApp } from '../src/server.ts';
import { emptyCampaign } from '../src/campaign.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('resolveAiConfig: дефолты, валидные переопределения и защита от небезопасных URL/моделей', () => {
  assert.deepEqual(resolveAiConfig({}), { model: defaultAiModel, endpoint: defaultAiEndpoint });
  assert.deepEqual(resolveAiConfig({
    GOULASH_AI_MODEL: 'gpt-4o-mini',
    GOULASH_AI_ENDPOINT: 'https://api.openai.com/v1/chat/completions',
  }), {
    model: 'gpt-4o-mini',
    endpoint: 'https://api.openai.com/v1/chat/completions',
  });
  for (const badModel of ['model with space', '../bad', 'a/../b', 'a'.repeat(101), '-leading']) {
    assert.throws(() => resolveAiConfig({ GOULASH_AI_MODEL: badModel }), /GOULASH_AI_MODEL/);
  }
  for (const badUrl of [
    'http://api.deepseek.com/chat/completions',
    'https://127.0.0.1/v1/chat',
    'https://localhost/v1/chat',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/v1/chat',
    'https://user:pass@api.deepseek.com/chat/completions',
    'https://api.deepseek.com/chat/completions#frag',
    'https://service.internal/v1/chat',
    'not-a-url',
  ]) {
    assert.throws(() => resolveAiConfig({ GOULASH_AI_ENDPOINT: badUrl }), /GOULASH_AI_ENDPOINT/);
  }
});

test('createPhraseIntelligence: использует настроенные model и endpoint', async () => {
  let seenUrl = '', seenBody: any;
  const ai = createPhraseIntelligence('test-key', async (url, init) => {
    seenUrl = String(url);
    seenBody = JSON.parse(String(init?.body));
    return Response.json({
      model: 'custom-model',
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ order: ['finding'] }) } }],
    });
  }, undefined, { model: 'custom-model', endpoint: 'https://llm.example.com/v1/chat/completions' });
  const result = await ai.explainOptimization!({ verdict: 'within_target', factIds: ['finding'] });
  assert.equal(seenUrl, 'https://llm.example.com/v1/chat/completions');
  assert.equal(seenBody.model, 'custom-model');
  assert.deepEqual(result, { order: ['finding'] });
});

test('UI регрессия аудита: /campaigns показывает бюджет, /connections без кампании без back-ссылки, offer-editor без h3, money без лишних ,00', () => {
  const item: CampaignCatalogItem = {
    id: 'c1', title: 'Rollstar', stage: 'created', state: 'draft', needsReview: false,
    region: 'Екатеринбург', budget: '7000', period: '7', budgetSource: 'direct',
    conditionsChanged: false, lastActivity: '2026-12-01T10:00:00Z',
  };
  const catalogHtml = renderCampaignCatalog([item]);
  assert.match(catalogHtml, /7\s000\s₽ на 7 дней/);

  const topConnections = renderDirectConnect(undefined, undefined, undefined);
  assert.doesNotMatch(topConnections, /Все кампании/);
  const scopedConnections = renderDirectConnect(undefined, undefined, { id: 'c1', name: 'Rollstar' });
  assert.match(scopedConnections, /К кампании/);

  const settingsHtml = renderConnectionSettings({
    revision: 1, campaigns: [], metrika: { configured: false },
    advertiser: { account: '10101', generation: 1 },
  });
  assert.doesNotMatch(settingsHtml, /Загрузится при открытии/);
  assert.match(settingsHtml, /Не проверена/);

  const offerHtml = renderOfferEditor(undefined, {});
  assert.doesNotMatch(offerHtml, /<h3\b/);
  assert.match(offerHtml, /class="editor-row-title"/);

  assert.equal(money(600000), '6\u00a0000\u00a0₽');
  assert.equal(money(23333), '233,33\u00a0₽');
});

test('renderPage: инлайн-CSS (устойчив к блокировщикам на ads.*), favicon, OAuth-навигация 5 разделов, /pilot без campaign-workspace и кнопка входа на /how-it-works', () => {
  const html = renderPage(undefined, '', false, true, 'Иван', { input: emptyCampaign, revision: 0 }, undefined, { section: 'overview' });
  assert.ok(html.includes(`<style>${styles}</style>`));
  assert.doesNotMatch(html, /<link rel="stylesheet" href="\/assets\/app\.css/);
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/assets\/favicon\.svg">/);
  assert.match(html, /<title>Рабочий стол · Goulash Реклама<\/title>/);
  const nav = html.match(/<nav class="nav" aria-label="Разделы">([\s\S]*?)<\/nav>/)![1];
  assert.deepEqual([...nav.matchAll(/>([^<]+)<\/a>/g)].map(m => m[1]), ['Рабочий стол', 'Кампании', 'Результаты', 'История', 'Подключения']);

  const guestGuide = renderPage(undefined, '', false, true, undefined, undefined, undefined, { section: 'how-it-works' });
  assert.match(guestGuide, /href="\/auth\/yandex"[^>]*>Войти через Яндекс ID/);

  const pilotHtml = renderPage(undefined, '', false, true, 'Иван', { input: emptyCampaign, revision: 0 }, undefined, {
    section: 'pilot',
    pilot: {
      id: 'c1', name: 'Rollstar', revision: 1, generation: 1,
      target: { run: 'r1', account: '10101', campaign: '1', ad: '2', period: { amountRub: '7000', startDate: '2026-12-09', endDate: '2026-12-15' } },
      state: { phase: 'draft', history: [] },
    },
  });
  assert.doesNotMatch(pilotHtml, /class="campaign-workspace"/);
  assert.equal((pilotHtml.match(/<h1\b/g) ?? []).length, 1);
});

test('ui-client.js: «Заполнить примером» не запрашивает confirm на пустой форме, но запрашивает при наличии ввода', () => {
  const script = readFileSync(new URL('../src/assets/ui-client.js', import.meta.url), 'utf8');
  function runSubmit(filled: boolean) {
    let confirms = 0, prevented = false;
    const controls: Record<string, { value: string }> = {
      campaignName: { value: filled ? 'Мой бизнес' : '' },
      description: { value: '' }, url: { value: '' }, region: { value: '' }, goal: { value: '' },
      preparationRevision: { value: '0' }, formStep: { value: '1' },
    };
    const listeners = new Map<string, (e: any) => void>();
    const form = {
      dataset: { plan: '1', scope: 's', dirty: '0', restored: '0', ack: '0', resumeAction: '/preparation/resume' },
      elements: { namedItem: (name: string) => controls[name] },
      addEventListener: (name: string, fn: (e: any) => void) => listeners.set(name, fn),
      setAttribute() {},
    };
    const nodes: Record<string, unknown> = {
      '#campaign-form': form, '#recovery': { hidden: true }, '#save-state': { textContent: '' },
      '#restore-work': { addEventListener() {} }, '#discard-work': { addEventListener() {} },
    };
    runInNewContext(script, {
      document: { addEventListener() {}, querySelector: (s: string) => nodes[s], querySelectorAll: () => [] },
      window: { addEventListener() {}, confirm: () => { confirms++; return false; } },
      URL, location: { href: 'http://localhost/prepare' }, queueMicrotask: (fn: () => void) => fn(),
      history: { replaceState() {} },
      FormData: class { entries() { return Object.entries(controls).map(([k, v]) => [k, v.value]); } },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    });
    listeners.get('submit')!({ submitter: { dataset: { operation: 'example' } }, preventDefault() { prevented = true; } });
    return { confirms, prevented };
  }
  assert.deepEqual(runSubmit(false), { confirms: 0, prevented: false });
  assert.deepEqual(runSubmit(true), { confirms: 1, prevented: true });
});

test('server HTTP: /assets/app.css, /assets/favicon.svg и /favicon.ico отдаются с нужными заголовками и CSP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'goulash-audit-'));
  const db = openDatabase(dir);
  const server = createApp(db);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { port } = server.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;

  const cssImmutable = await fetch(`${origin}/assets/app.css?v=${stylesHash}`);
  assert.equal(cssImmutable.status, 200);
  assert.equal(cssImmutable.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(cssImmutable.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(cssImmutable.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await cssImmutable.text(), styles);

  const cssUnversioned = await fetch(`${origin}/assets/app.css`);
  assert.equal(cssUnversioned.status, 200);
  assert.equal(cssUnversioned.headers.get('cache-control'), 'no-cache');

  const fav = await fetch(`${origin}/favicon.ico`);
  assert.equal(fav.status, 200);
  assert.equal(fav.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(await fav.text(), faviconSvg);

  const home = await fetch(`${origin}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy') ?? '', /style-src 'self' 'unsafe-inline'/);
  await home.text();
});
