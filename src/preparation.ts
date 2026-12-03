import { cachedPlan, researchPayload, sourceProvenance, geoSnapshot } from './cached-research.ts';
import type { CachedResearch } from './cached-research.ts';
import { groundedFacts, groundedPayload, validateGrounded, policyHash } from './phrase-policy.ts';
import { applyGrounded } from './phrase-strategy.ts';
import { geographyGuard } from './geo-policy.ts';
import { randomUUID } from 'node:crypto';
import type { openDatabase } from './database.ts';
import { directCalendarDate, exampleCampaign, minimumPeriodBudget, readCampaignForm } from './campaign.ts';
import { campaignHeadline, suggestWording } from './ad-wording.ts';
import type { CampaignDraft } from './campaign.ts';
import { DirectError, directId } from './direct-api.ts';
import { validateProfile, validateMeanings, wordingCandidates, reviewedWording, wordingPromptVersion, WordingValidationError } from './phrase-intelligence.ts';
import type { SearchProfile, PhraseIntelligence, Meaning, ProviderMeta, WordingVariant } from './phrase-intelligence.ts';
import { newStrategyPlan, confirmStrategy, gatherCandidates, judgmentCandidates, applyMeanings, unassessedMeaningReason } from './phrase-strategy.ts';
import type { MeaningEvaluation, StrategyCandidate } from './phrase-strategy.ts';
import { readPhrases, readNegativePhrases, phraseKey, foreignGeography, wordstatNotice } from './search-phrases.ts';
import type { Wordstat, GeoRegion } from './search-phrases.ts';
import { initialPreparation, descriptionHash, profileHash, selectionHash, judgmentHash, researchHash, planCurrent, validEntry, hash, fingerprint, PreparationConflict, manualWordingFields, targetCpaInKopecks } from './campaign-plan.ts';
import type { CampaignPreparation, CampaignPlan, SavedPreparation, StrategyRun, Attempt } from './campaign-plan.ts';

export type PreparationView = { saved: SavedPreparation; plan?: CampaignPlan; current: boolean; run?: StrategyRun; runs: StrategyRun[];
  lastReadyStep: CampaignPreparation['step'];
  ai: boolean; wordstat: boolean; errors?: Record<string, string>; conflict?: boolean; currentRevision?: number; campaignRevision: number;
  form?: URLSearchParams; legacy: boolean; message?: string; acknowledged?: boolean; latest?: CampaignPreparation; unsaved?: boolean; restored?: boolean;
  cached?: boolean; campaign?: { draft: CampaignDraft; revision: number };
  wordingAvailable?: boolean; wordingRun?: StrategyRun; wordingVariants?: WordingVariant[] };
const one = (form: URLSearchParams, key: string, fallback = '') => {
  if (form.getAll(key).length > 1) throw new DirectError('Поле передано несколько раз. Обновите форму.');
  return (form.get(key) ?? fallback).trim();
};
const lines = (s: string) => s.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
const splitPhraseList = (s: string) => s.split(/[,\r\n]+/u).map(s => s.trim()).filter(Boolean);
// Keep the original group key so saved suggestions and rejected attempts survive prompt changes.
const wordingKey = (p: CampaignPreparation) => 'wording:' + hash(['ad-wording-1', profileHash(p), p.input.region]);
const latestWording = (runs: StrategyRun[], key: string) => runs.find(run => run.key === key || run.key.startsWith(key + ':retry:'));
const guidedName = (p: CampaignPreparation) => Boolean(p.campaignName && p.campaignName.length <= 70 && !/[\x00-\x1f\x7f]/.test(p.campaignName));
function researchEvaluation(run: StrategyRun): MeaningEvaluation {
  const attempt = run.attempts.find(a => a.kind === 'judge');
  if (!attempt) return { status: 'not-started', ...(run.plan.strategy.requests.some(r => r.phase !== 'complete') ? { reason: 'incomplete-research' as const } : {}) };
  if (attempt.status !== 'succeeded') return { status: 'unavailable' };
  const input = attempt.input as { candidates?: { id: string }[]; limit?: number } | undefined;
  if (!Array.isArray(input?.candidates) || !input.candidates.every(c => typeof c?.id === 'string') || !Array.isArray((attempt.result as any)?.judgments ?? attempt.result)) return { status: 'unavailable' };
  const ids = input.candidates.map(c => c.id), result = (attempt.result as any)?.judgments ?? attempt.result;
  if (new Set(ids).size !== ids.length || result.length !== ids.length || !ids.every(id => result.some(r => r?.id === id))) return { status: 'unavailable' };
  return { status: 'complete', submittedIds: ids, ...(Number.isSafeInteger(input.limit) && input.limit! > 0 ? { limit: input.limit } : {}) };
}
export function researchCandidateReason(run: StrategyRun, candidate: StrategyCandidate) {
  if (candidate.assessment?.policyReasons.length) return candidate.assessment.policyReasons.join(' ');
  if (candidate.assessment?.model) return candidate.reason;
  if (candidate.decision === 'exclude') return candidate.reason;
  const evaluation = researchEvaluation(run);
  if (evaluation.status === 'complete' && evaluation.submittedIds.includes(candidate.id)) return candidate.reason;
  return unassessedMeaningReason(candidate.id, evaluation);
}
const failure = (error: unknown): Attempt['status'] => error instanceof DirectError && ('notSent' in error || /HTTP (401|403|429|\d{3})/.test(error.message)) ? 'failed'
  : error instanceof DirectError && /провер|непол|некоррект|большой/.test(error.message) ? 'rejected' : 'unknown';

function researchFailure(provider: string, error: unknown) {
  if (error instanceof DirectError) return error.message;
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
    return `${provider} не ответил вовремя. Повторный запрос автоматически не отправляется.`;
  return `Ответ ${provider} не получен полностью. Проверьте доступ и используйте сохранённые фразы.`;
}
function automaticSelection(p: CampaignPreparation, run?: StrategyRun) {
  return Boolean(run && ['research','derived','rejudge'].includes(run.kind) && run.plan.policyHash === policyHash && run.profileHash === profileHash(p) && run.judgmentHash === judgmentHash(p) && run.status === 'complete' && p.selection.phrases.every(s => {
    const candidate = run.plan.strategy.candidates.find(c => c.phrase === s);
    return candidate?.decision === 'include' && candidate.count !== null && BigInt(candidate.count) > 0n && candidate.evidence.length > 0 &&
      candidate.evidence.every(e => Number.isFinite(Date.parse(e.at)) && Date.now() - Date.parse(e.at) <= 86400000);
  }));
}
export function lastReadyStep(p: CampaignPreparation): CampaignPreparation['step'] {
  if (Object.keys(validEntry(p)).length) return 1;
  if (p.profile?.confirmedHash !== profileHash(p)) return 2;
  const adErrors = readCampaignForm(new URLSearchParams(p.input), 'confirm').errors;
  delete adErrors.budget; delete adErrors.period;
  if (Object.keys(adErrors).length) return 3;
  const checked = p.selection.phrases.length && p.selection.checkedHash === selectionHash(p);
  return checked ? 4 : 3;
}
function nextOfferId(used: Set<string>) {
  let id = 1;
  while (used.has('offer-' + id)) id++;
  return 'offer-' + id;
}
export function hasProfileInput(profile?: SearchProfile) {
  return Boolean(profile && (profile.offers.length || profile.ownBrands.length || profile.exclusions.length || profile.uncertainty.length));
}

export function researchGroundingIssue(preparation: CampaignPreparation) {
  const profile = preparation.profile?.value;
  if (!profile) return '';
  const supported = new Set(groundedFacts(preparation.input, profile).filter(fact => fact.kind === 'offer').map(fact => fact.offerId));
  const missing = profile.offers.filter(offer => !supported.has(offer.id)).map(offer => `«${offer.name}»`);
  return missing.length ? `Для подбора с AI добавьте на шаге «О бизнесе» сведения о предложениях ${missing.join(', ')}. Фразы можно указать вручную.` : '';
}

export function readProfileForm(form: URLSearchParams, keepEmpty = false): SearchProfile {
  const offers: SearchProfile['offers'] = [];
  const editorVersion = one(form, 'editorVersion');
  const usedIds = new Set([0, 1, 2].map(i => one(form, 'offerId' + i)).filter(Boolean));
  for (let i = 0; i < 3; i++) {
    const name = one(form, `offer${i}`), evidence = one(form, `evidence${i}`);
    const seeds = lines(one(form, `seeds${i}`));
    const aliases = lines(one(form, 'aliases' + i)), delivery = one(form, 'delivery' + i) === 'yes';
    const kind = one(form, 'kind' + i, 'service') as SearchProfile['offers'][number]['kind'];
    if (!name && (!evidence || editorVersion === '3') && !aliases.length && !seeds.length && !delivery && kind === 'service' && !(keepEmpty && form.has('offer' + i))) continue;
    const id = one(form, 'offerId' + i) || nextOfferId(usedIds);
    usedIds.add(id);
    offers.push({ id, name, kind, delivery, evidence, aliases,
      seeds: seeds.length || !name ? seeds : [name.toLocaleLowerCase('ru').replace(/[^\p{L}\p{N} ]/gu, '').trim()] });
  }
  const exclusions: SearchProfile['exclusions'] = [];
  for (let i = 0; i < 10; i++) {
    const phrase = one(form, 'exclude' + i), evidence = one(form, 'excludeEvidence' + i);
    if (phrase || (editorVersion !== '3' && evidence) || (keepEmpty && form.has('exclude' + i))) exclusions.push({ phrase, evidence });
  }
  const entries = (name: string, limit: number, legacyKey: string) => ['2', '3'].includes(editorVersion)
    ? Array.from({ length: limit }, (_, i) => name + i).filter(key => form.has(key)).map(key => one(form, key)).filter(s => s || keepEmpty)
    : lines(one(form, legacyKey));
  return { offers, ownBrands: entries('brand', 3, 'ownBrands'), exclusions, uncertainty: entries('question', 4, 'uncertainty') };
}

function confirmedFacts(profile: SearchProfile, description: string, previous?: SearchProfile) {
  const sentences = description.split(/\r?\n+|(?<=[.!?…])\s+/u).map(value => value.trim());
  const positive = (value: string) => !/(^|[^\p{L}])(не|нет|без|кроме)([^\p{L}]|$)/iu.test(value);
  const stored = (value: string | undefined) => value && description.includes(value) ? value : '';
  for (const offer of profile.offers) {
    const prior = previous?.offers.find(row => row.id === offer.id && row.name === offer.name && row.delivery === offer.delivery);
    const sentence = sentences.find(value => value.length <= 240 && positive(value) &&
      value.toLocaleLowerCase('ru').includes(offer.name.toLocaleLowerCase('ru')) && (!offer.delivery || /достав|привез|привоз/iu.test(value)));
    offer.evidence = stored(prior?.evidence) || sentence || (offer.delivery ? `Доставка: ${offer.name}` : offer.name);
  }
  for (const exclusion of profile.exclusions) {
    const prior = previous?.exclusions.find(row => row.phrase === exclusion.phrase);
    exclusion.evidence = stored(prior?.evidence) || `Не рекламируем ${exclusion.phrase}`;
  }
}

// Native submit fallback for adding or removing a row when scripting is unavailable.
function editProfileRows(form: URLSearchParams): SearchProfile {
  const profile = readProfileForm(form, true), action = one(form, 'rowAction');
  const match = /^(add|remove)-(offer|exclude|brand|question)(?:-(\d+))?$/.exec(action);
  if (!match) throw new DirectError('Не удалось изменить список. Обновите страницу.');
  const kind = match[2], limit = { offer: 3, exclude: 10, brand: 3, question: 4 }[kind]!;
  const list = kind === 'offer' ? profile.offers : kind === 'exclude' ? profile.exclusions : kind === 'brand' ? profile.ownBrands : profile.uncertainty;
  if (match[1] === 'remove') {
    const index = Number(match[3]);
    if (Number.isInteger(index) && index >= 0 && index < list.length && (kind !== 'offer' || list.length > 1)) list.splice(index, 1);
  } else if (list.length < limit) {
    if (kind === 'offer') profile.offers.push({ id: nextOfferId(new Set(profile.offers.map(o => o.id))), name: '', kind: 'service', aliases: [], seeds: [], evidence: '', delivery: false });
    else if (kind === 'exclude' && profile.exclusions.every(entry => entry.phrase)) profile.exclusions.push({ phrase: '', evidence: '' });
    else if (kind === 'brand' && profile.ownBrands.every(Boolean)) profile.ownBrands.push('');
    else if (kind === 'question' && profile.uncertainty.every(Boolean)) profile.uncertainty.push('');
  }
  return profile;
}
export function createPreparationService(db: ReturnType<typeof openDatabase>, intelligence?: PhraseIntelligence, wordstat?: Wordstat,
  geo?: (owner: string) => Promise<GeoRegion[]>, cached: CachedResearch = {}, researchAllowed: (owner: string) => boolean = () => true) {
  function snapshotFor(owner: string, run: StrategyRun | undefined, campaignId: string) {
    return run?.geoSnapshot ?? db.readRun(owner,run?.derivation?.geoSnapshotRunId,campaignId)?.value.geoSnapshot ?? cached.geo;
  }
  function view(owner: string, pending?: SavedPreparation, form?: URLSearchParams, campaignId = 'default'): PreparationView {
    const campaign = db.readCampaign(owner, campaignId), preparation = db.readPreparation(owner, campaignId);
    const saved = pending ?? preparation ?? { revision: 0, value: initialPreparation(campaign) };
    const plan = db.readPlan(owner, saved.value.confirmedPlanId, campaignId);
    const run = db.readRun(owner, saved.value.activeRunId, campaignId)?.value;
    const externalConflict = saved.value.baseCampaignRevision !== (campaign?.revision ?? 0);
    const runs = db.readRuns(owner, campaignId);
    const wordingRun = saved.value.guided ? latestWording(runs, wordingKey(saved.value)) : undefined;
    const wording = wordingRun?.attempts[0];
    return { saved, plan, campaign, cached: Boolean(snapshotFor(owner, run, campaignId)), current: planCurrent(plan, saved, campaign), run,
      lastReadyStep: lastReadyStep(saved.value),
      runs, ai: Boolean(intelligence && researchAllowed(owner)), wordstat: Boolean(wordstat && geo && researchAllowed(owner)), campaignRevision: campaign?.revision ?? 0,
      wordingAvailable: Boolean(saved.value.guided && intelligence?.wording && intelligence.reviewWording && researchAllowed(owner)),
      wordingRun, wordingVariants: wording?.status === 'succeeded' ? wording.result as WordingVariant[] : undefined,
      legacy: !preparation && Boolean(campaign), form,
      ...(externalConflict ? { conflict: true, latest: preparation?.value, currentRevision: preparation?.revision ?? 0 } : {}),
      unsaved: Boolean(pending && hash(saved.value) !== hash(preparation?.value ?? initialPreparation(campaign))) };
  }
  function readInput(form: URLSearchParams, p: CampaignPreparation) {
    const next = structuredClone(p);
    for (const key of ['description', 'url', 'region', 'budget', 'period', 'title', 'adText'] as const) {
      next.input[key] = one(form, key, p.input[key]).slice(0, 4096);
    }
    next.goal = one(form, 'goal', p.goal).slice(0, 4096);
    if (p.guided && form.has('campaignName')) next.campaignName = one(form, 'campaignName').slice(0, 4096);
    if (p.guided && form.has('targetCpa')) next.targetCpa = one(form, 'targetCpa').slice(0, 40);
    const edited = (['title', 'adText'] as const).filter(key => next.input[key] !== p.input[key]);
    if (edited.length) {
      next.manualWording = [...new Set([...manualWordingFields(p), ...edited])];
      next.wordingOrigin = 'manual';
    }
    if (form.has('profileEditor')) {
      const value = readProfileForm(form);
      const cleared = !hasProfileInput(value) && (hasProfileInput(p.profile?.value) || form.has('profilePresented'));
      if (cleared || hash(value) !== hash(p.profile?.value)) next.profile = { value, proposal: p.profile?.proposal, descriptionHash: descriptionHash(next.input.description),
        origin: p.profile?.origin === 'ai' || p.profile?.origin === 'mixed' ? 'mixed' : 'manual', editedPaths: cleared ? ['user-correction', 'empty-editor'] : ['user-correction'] };
    }
    if (form.has('selectionEditor')) {
      next.selection.phrases = [...form.getAll('selected'), ...splitPhraseList(one(form, 'phrases'))];
      next.selection.negatives = splitPhraseList(one(form, 'negatives'));
      if (p.activeRunId && one(form, 'candidateRun') === p.activeRunId &&
          selectionHash(next) !== selectionHash(p)) next.selection.editedRunId = p.activeRunId;
    }
    return next;
  }
  function save(owner: string, p: CampaignPreparation, revision: number, campaignId: string, run?: StrategyRun, campaignRevision?: number) {
    // Archive the previous single-slot cache before publishing any replacement.
    const old = db.readPhrasePlan(owner, campaignId);
    if (old && !db.readRuns(owner, campaignId).some(r => r.kind === 'legacy' && r.imported?.id === old.id)) {
      const archive: StrategyRun = { id: randomUUID(), key: `legacy:${old.id}`, kind: 'legacy', input: p.input,
        profileHash: '', status: 'complete', plan: newStrategyPlan(p.input, p.baseCampaignRevision), attempts: [], imported: old };
      db.savePreparation(owner, p, revision, archive, campaignRevision, campaignId);
      const latest = db.readPreparation(owner, campaignId)!;
      return run ? db.savePreparation(owner, p, latest.revision, run, campaignRevision, campaignId) : latest;
    }
    return db.savePreparation(owner, p, revision, run, campaignRevision, campaignId);
  }
  async function action(owner: string, action: string, form: URLSearchParams, actor: string, campaignId = 'default'): Promise<{ status: number; view: PreparationView; message: string }> {
    const currentView = (pending?: SavedPreparation, inputs?: URLSearchParams) => view(owner, pending, inputs, campaignId);
    const current = currentView(), before = current.saved;
    let p = structuredClone(before.value), revision = before.revision;
    const show = (status: number, message: string, errors?: Record<string, string>) => ({ status, message,
      view: { ...currentView({ revision, value: p }, form), errors } });
    const conflict = (message: string) => {
      const latest = currentView(), inputRevision = form.get('preparationRevision') ?? '';
      return { status: 409, message, view: { ...currentView({ revision: /^(0|[1-9]\d{0,8})$/.test(inputRevision) ? Number(inputRevision) : 0, value: p }, form),
        conflict: true, latest: latest.saved.value, currentRevision: latest.saved.revision, campaign: latest.campaign, campaignRevision: latest.campaignRevision,
        ...(action === 'resume' ? { restored: true } : {}) } };
    };
    try {
      if (['profile', 'research', 'continue-research', 'rejudge', 'recover-rejudge'].includes(action) && !researchAllowed(owner))
        return show(403, 'Платное исследование выключено администратором или недоступно этому владельцу. Сохранённые данные и ручная подготовка доступны.');
      p = readInput(form, p);
      if (['recover-rejudge','reprocess','rejudge','offer','confirm'].includes(action) && one(form,'policyHash') !== policyHash) throw new DirectError('Правила обновлены. Откройте актуальную страницу и проверьте список.');
      if (action === 'resume') p.step = Math.min(4, Math.max(1, Number(one(form, 'formStep', '1')) || 1)) as 1;
      const expected = one(form, action === 'resolve' ? 'currentRevision' : 'preparationRevision');
      if (!/^(0|[1-9]\d{0,8})$/.test(expected) || Number(expected) !== before.revision) {
        return conflict('Подготовка изменена в другой вкладке. Ваш ввод сохранён; сравните варианты.');
      }
      if (action === 'resolve') {
        const shownCampaignRevision = one(form, 'currentCampaignRevision');
        if (!/^(0|[1-9]\d{0,8})$/.test(shownCampaignRevision) || Number(shownCampaignRevision) !== current.campaignRevision)
          return conflict('Сохранённое объявление изменилось после сравнения или его версия не указана. Сравните обе актуальные версии; замена не сохранена.');
        if (one(form, 'replace') !== 'yes') return { ...conflict('Подтвердите замену после сравнения версий.'), status: 400 };
        p.baseCampaignRevision = Number(shownCampaignRevision);
      } else if (p.baseCampaignRevision !== current.campaignRevision) {
        return conflict('Сохранённое объявление изменилось вне мастера. Сравните версии перед подтверждением.');
      }
      const saveHere = () => { const saved = save(owner, p, revision, campaignId, undefined, action === 'resolve' ? p.baseCampaignRevision : undefined); revision = saved.revision; p = saved.value; };
      if (action === 'edit-rows') {
        p.step = 2;
        p.profile = { ...p.profile, value: editProfileRows(form), origin: p.profile?.origin ?? 'manual', descriptionHash: descriptionHash(p.input.description), editedPaths: ['user-correction'] };
        return show(200, '');
      }
      if (action === 'resume') { const result = show(200, 'Восстановлен несохранённый ввод. Подтверждение не выполнялось.'); result.view.restored = true; return result; }
      if (action === 'example') {
        p.input = { ...p.input, ...exampleCampaign }; p.goal = 'Обращения по доставке суши и роллов'; p.step = 1;
        if (p.guided) {
          p.campaignName = 'Доставка суши и роллов';
          p.profile = {
            value: {
              offers: [{ id: 'offer-1', name: 'Суши и роллы', kind: 'product', delivery: true,
                evidence: 'доставляет суши и роллы', aliases: [], seeds: ['суши и роллы'] }],
              ownBrands: [], exclusions: [], uncertainty: [],
            },
            descriptionHash: descriptionHash(p.input.description), origin: 'manual', editedPaths: [],
          };
        } else delete p.profile;
        p.selection = { phrases: [], negatives: [], source: 'manual' }; delete p.activeRunId; saveHere();
        return show(200, 'Заполнен вымышленный пример. Формулировки объявления сохранены.');
      }
      if (action === 'back' || action === 'save' || action === 'resolve') {
        if (action === 'save') p.explicitlySaved = true;
        if (action === 'back') {
          const target = Number(one(form, 'step', '1'));
          if (!Number.isInteger(target) || target < 1 || target > 4) throw new DirectError('Выберите этап подготовки.');
          if (target > before.value.step) {
            if (fingerprint(p) !== fingerprint(before.value)) throw new DirectError('Есть несохранённые изменения. Нажмите «Далее», чтобы проверить их, или сохраните черновик.');
            if (target > current.lastReadyStep) throw new DirectError('Сначала пройдите проверку на предыдущем этапе.');
          }
          p.step = target as CampaignPreparation['step'];
        }
        saveHere(); return show(200, 'Черновик сохранён.');
      }
      if (action === 'entry') {
        const errors = validEntry(p); if (Object.keys(errors).length) { p.step = 1; return show(400, 'Исправьте отмеченные поля. Ввод оставлен в форме.', errors); }
        p.step = 2; saveHere(); return show(200, 'Сведения о бизнесе сохранены. Выберите товары или услуги для рекламы.');
      }
      if (action === 'profile') {
        const errors = validEntry(p); if (Object.keys(errors).length) return show(400, 'Сначала заполните бизнес и условия.', errors);
        if (!intelligence || one(form, 'aiConsent') !== 'yes') return show(400, 'Нужно подключение DeepSeek и согласие на один платный разбор описания. Ручное заполнение доступно.');
        const key = `profile:${descriptionHash(p.input.description)}`;
        const old = db.readRuns(owner, campaignId).find(r => r.key === key);
        if (old) { p.activeRunId = old.id; p.step = 2; saveHere(); return show(200, 'Показана сохранённая попытка. Новый платный запрос не отправлялся.'); }
        const run: StrategyRun = { id: randomUUID(), key, kind: 'profile', input: structuredClone(p.input), profileHash: descriptionHash(p.input.description),
          status: 'running', plan: newStrategyPlan(p.input, p.baseCampaignRevision), attempts: [] };
        p.activeRunId = run.id; p.step = 2;
        const attempt: Attempt = { id: randomUUID(), kind: 'profile', input: { description: p.input.description, version: 'e1-facts-1' },
          at: new Date().toISOString(), status: 'pending' }; run.attempts.push(attempt);
        revision = save(owner, p, revision, campaignId, run).revision;
        let runRevision = 1;
        try {
          const profile = validateProfile(await intelligence.profile(run.input, meta => Object.assign(attempt, meta)), run.input.description);
          run.plan.strategy.profile = profile; run.plan.strategy.proposal = structuredClone(profile); run.plan.strategy.phase = 'profile-review';
          attempt.status = 'succeeded'; attempt.result = profile; run.status = 'complete';
        } catch (error) { attempt.status = failure(error); attempt.error = 'Проверенный профиль не получен. Автоматического повтора нет.';
          if (error instanceof DirectError && 'notSent' in error) { attempt.notSent = true; attempt.error = error.message; }
          run.plan.strategy.phase = 'failed'; run.status = 'stopped'; }
        attempt.finishedAt = new Date().toISOString(); db.saveRun(owner, run, runRevision, campaignId);
        return { status: attempt.status === 'succeeded' ? 200 : 502, view: { ...currentView(), acknowledged: true }, message: attempt.status === 'succeeded'
          ? 'Предложение DeepSeek сохранено. Проверьте и исправьте факты.' : attempt.error! };
      }
      if (action === 'use-profile') {
        const run = db.readRun(owner, one(form, 'runId'), campaignId)?.value;
        if (!run?.plan.strategy.profile || run.profileHash !== descriptionHash(p.input.description)) throw new DirectError('Разбор относится к другому описанию.');
        p.profile = { value: structuredClone(run.plan.strategy.profile), proposal: run.plan.strategy.proposal,
          origin: 'ai', editedPaths: [], descriptionHash: descriptionHash(p.input.description) }; p.step = 2; saveHere();
        return show(200, 'Предложенный вариант применён. Подтвердите или исправьте его.');
      }
      if (action === 'confirm-profile') {
        const entered = readProfileForm(form), errors: Record<string, string> = {};
        const confirmedByOwner = one(form, 'editorVersion') === '3';
        if (p.guided) {
          Object.assign(errors, validEntry(p));
          if (!guidedName(p)) errors.campaignName = 'Введите название до 70 символов в одну строку.';
        }
        const proposal = current.run?.kind === 'profile' && current.run.profileHash === descriptionHash(p.input.description) ? current.run.plan.strategy.profile : p.profile?.proposal;
        if (p.guided && confirmedByOwner && !entered.offers.length && !hasProfileInput(before.value.profile?.value) && !proposal) {
          const evidence = p.input.description.split(/\r?\n+|(?<=[.!?…])\s+/u, 1)[0].trim();
          const name = evidence.replace(/[.!?…]+$/u, '').trim();
          const seed = name.toLocaleLowerCase('ru').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
          if (name.length <= 70 && seed && seed.split(' ').length <= 7 &&
            !/(?<!\p{L})(не|нет|без|кроме|если|только)(?!\p{L})/iu.test(name))
            entered.offers.push({ id: 'offer-1', name, evidence, seeds: [seed], aliases: [], kind: 'service', delivery: false });
        }
        if (!entered.offers.length) errors.offer0 = p.guided ? 'Введите короткое название товара или услуги для подбора фраз.' : 'Укажите хотя бы одно предложение.';
        entered.offers.forEach((o, i) => { if (!o.name) errors['offer' + i] = 'Укажите название товара или услуги.';
          if (confirmedByOwner) return;
          if (!o.evidence || !p.input.description.includes(o.evidence)) errors['evidence' + i] = 'Укажите источник предложения в описании бизнеса.';
          else if (o.delivery && !/достав|привез|привоз/iu.test(o.evidence)) errors['evidence' + i] = 'Доставка должна быть явно указана в этой цитате.'; });
        entered.exclusions.forEach((x, i) => {
          if (!x.phrase) errors['exclude' + i] = 'Назовите товар или условие для исключения.';
          if (!confirmedByOwner && (!x.evidence || !p.input.description.includes(x.evidence) || !/(^|\s)(не|без|кроме)(\s|$)/iu.test(x.evidence) || !x.evidence.toLocaleLowerCase('ru').includes(x.phrase.toLocaleLowerCase('ru'))))
            errors['excludeEvidence' + i] = 'Скопируйте фрагмент описания, где исключение названо вместе со словами «не», «без» или «кроме».';
        });
        if (!confirmedByOwner) entered.ownBrands.forEach((brand, i) => { if (!p.input.description.toLocaleLowerCase('ru').includes(brand.toLocaleLowerCase('ru'))) errors['brand' + i] = 'Укажите бренд так, как он написан в описании.'; });
        if (Object.keys(errors).length) { p.step = 2; return show(400, 'Проверьте отмеченные поля предложения.', errors); }
        if (confirmedByOwner) {
          const savedProfile = before.value.profile;
          const accepted = savedProfile?.confirmedHash === profileHash(before.value) ? savedProfile?.value : undefined;
          confirmedFacts(entered, p.input.description, accepted ?? proposal);
        }
        let value: SearchProfile;
        try { value = validateProfile(entered, p.input.description, confirmedByOwner ? 'owner' : 'description'); }
        catch { p.step = 2; return show(400, 'Проверьте названия, синонимы и поисковые фразы. Используйте до двух коротких фраз без знаков препинания для каждого предложения.'); }
        p.profile = { value, proposal, descriptionHash: descriptionHash(p.input.description),
          origin: proposal ? hash(proposal) === hash(value) ? 'ai' : 'mixed' : 'manual', editedPaths: proposal && hash(proposal) !== hash(value) ? ['user-correction'] : [] };
        p.profile.confirmedHash = profileHash(p); p.profile.confirmedAt = new Date().toISOString();
        const suggested = suggestWording(p.input.description, value.offers);
        const manual = manualWordingFields(p);
        if (!manual.includes('title')) p.input.title = p.guided ? campaignHeadline(p.campaignName) : suggested.title;
        if (!manual.includes('adText')) p.input.adText = suggested.adText;
        p.step = 3; saveHere(); return show(200, 'Предложение сохранено. Проверьте текст объявления.');
      }
      if (action === 'suggest-wording') {
        if (!p.profile || p.profile.confirmedHash !== profileHash(p)) throw new DirectError('Сначала подтвердите товары и услуги из текущего описания.');
        Object.assign(p.input, suggestWording(p.input.description, p.profile.value.offers));
        delete p.manualWording;
        p.wordingOrigin = 'suggested'; p.step = 3; saveHere();
        return show(200, 'Текст объявления обновлён по вашему описанию.');
      }
      if (action === 'wording' || action === 'use-wording') {
        if (!p.guided || p.step !== 3 || !p.profile || p.profile.confirmedHash !== profileHash(p))
          throw new DirectError('Сначала подтвердите актуальное предложение.');
        const key = wordingKey(p);
        const previous = latestWording(current.runs, key);
        if (action === 'use-wording') {
          const choice = one(form, 'variant');
          const attempt = previous?.attempts[0];
          const variants = attempt?.result as WordingVariant[] | undefined;
          if (!previous || !['0', '1'].includes(choice) || one(form, 'wordingRun') !== previous.id ||
              attempt?.status !== 'succeeded' || !variants?.[Number(choice)])
            throw new DirectError('Сохранённый вариант относится к другим условиям. Обновите страницу.');
          const { title, adText } = variants[Number(choice)];
          Object.assign(p.input, { title, adText });
          p.manualWording = ['title', 'adText'];
          p.wordingOrigin = 'manual';
          saveHere();
          return show(200, 'Вариант подставлен. Проверьте текст и исправьте его при необходимости.');
        }
        if (!current.wordingAvailable) return show(403, 'Варианты DeepSeek недоступны для этого кабинета. Текст можно заполнить вручную.');
        if (one(form, 'wordingConsent') !== 'generate-and-review') throw new DirectError('Подтвердите до двух платных запросов для генерации и проверки объявлений в актуальной форме.');
        const retryOf = one(form, 'retryWordingRun');
        if (retryOf && !previous) return show(409, 'Описание изменилось. Откройте актуальную форму запроса.');
        const retryableStatus = previous?.attempts[0]?.status;
        const retry = (retryableStatus === 'rejected' || retryableStatus === 'failed' || retryableStatus === 'unknown') && retryOf === previous?.id;
        if (previous && !retry) return hash(p) === hash(before.value) ? show(200, 'Показана сохранённая попытка. Второй запрос не отправлялся.')
          : show(409, 'Варианты уже запрошены. Текущий ввод остался в редакторе.');
        const attempt: Attempt = { id: randomUUID(), kind: 'wording', input: { description: p.input.description, promptVersion: wordingPromptVersion },
          at: new Date().toISOString(), status: 'pending', wordingRequests: 2 };
        const run: StrategyRun = { id: randomUUID(), key: retry ? key + ':retry:' + retryOf : key, kind: 'wording', input: structuredClone(p.input), profileHash: profileHash(p),
          status: 'running', plan: newStrategyPlan(p.input, p.baseCampaignRevision), attempts: [attempt] };
        save(owner, p, revision, campaignId, run, p.baseCampaignRevision);
        let status = 200;
        const usageByStep: Record<string, unknown> = {};
        const record = (step: 'generation' | 'review') => ({ model, usage }: ProviderMeta) => {
          if (model) attempt.model = model;
          if (usage) { usageByStep[step] = usage; attempt.usage = usageByStep; }
        };
        try {
          attempt.wordingRequests = 1;
          const generated = await intelligence!.wording!(run.input.description, record('generation'));
          const candidates = wordingCandidates(generated, run.input.description);
          attempt.wordingRequests = 2;
          const review = await intelligence!.reviewWording!(run.input.description, candidates, record('review'));
          attempt.result = reviewedWording(candidates, review);
          attempt.status = 'succeeded';
          run.status = 'complete';
        } catch (error) {
          const rejected = error instanceof WordingValidationError || error instanceof SyntaxError;
          status = rejected ? 200 : 502;
          attempt.status = rejected ? 'rejected' : failure(error);
          const isTimeout = error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
          const isNetwork = error instanceof TypeError && /fetch failed/i.test(error.message);
          attempt.error = error instanceof DirectError ? error.message
            : error instanceof SyntaxError ? 'DeepSeek вернул нечитаемый ответ. Проверенных вариантов нет.'
            : isTimeout || isNetwork ? 'DeepSeek не ответил вовремя (ошибка связи). Повторите запрос или введите текст вручную.'
            : 'Ответ DeepSeek не подтверждён. Введите текст вручную.';
          if (!rejected) {
            const causeCode = (error as { cause?: { code?: unknown } })?.cause?.code;
            console.error(`[wording] ${attempt.status} name=${error instanceof Error ? error.name : typeof error} code=${typeof causeCode === 'string' ? causeCode : 'none'} req=${attempt.wordingRequests ?? 1}`);
          }
          run.status = 'stopped';
        }
        attempt.finishedAt = new Date().toISOString();
        db.saveRun(owner, run, 1, campaignId);
        return { status, view: { ...currentView(), acknowledged: true },
          message: attempt.error ?? 'Выберите текст для объявления.' };
      }
      if (action === 'recover-rejudge') {
        p.selection = structuredClone(before.value.selection);
        if(hash(p)!==hash(before.value)) throw new DirectError('Сначала сохраните изменения ввода.');
        const stored = db.readRun(owner, p.activeRunId, campaignId), run=stored?.value;
        if(!run || run.kind!=='rejudge' || !snapshotFor(owner, run, campaignId) || !intelligence?.recoverGrounded || run.profileHash!==profileHash(p) || run.judgmentHash!==judgmentHash(p)) throw new DirectError('Нет подходящего сохранённого ответа для восстановления.');
        const attempt=run.attempts[0],payload=researchPayload(run.plan,p.input);
        if(attempt.status==='succeeded')return show(200,'Ответ уже сохранён. Провайдер не вызван.');
        const recovered=await intelligence.recoverGrounded(payload);
        if(!recovered)throw new DirectError('Полный ответ не найден в журнале. Повтор провайдера запрещён.');
        if(hash(attempt.input)!==payload.inputHash || (attempt as any).contract?.payloadHash!==payload.payloadHash)throw new DirectError('Ответ относится к другому input.');
        const response=validateGrounded(recovered.response,payload);Object.assign(attempt,recovered.metadata,{result:response,status:'succeeded',finishedAt:recovered.receivedAt});
        applyGrounded(run.plan,run.input,snapshotFor(owner, run, campaignId)!.rows,response);run.status='complete';db.saveRun(owner, run, stored!.revision, campaignId);
        return show(200,'Полученный ранее ответ восстановлен из журнала. Новых вызовов0.');
      }
      if (action === 'reprocess' || action === 'rejudge') {
        p.selection = structuredClone(before.value.selection);
        if (hash(p) !== hash(before.value)) throw new DirectError('Сначала сохраните изменения ввода.');
        if (p.profile?.confirmedHash !== profileHash(p)) throw new DirectError('Подтвердите факты бизнеса.');
        const active = db.readRun(owner, p.activeRunId, campaignId)?.value;
        const source = active?.derivation?.sourceRunId ? db.readRun(owner, active.derivation.sourceRunId, campaignId)?.value : active;
        if (!source || source.kind !== 'research') throw new DirectError('Нет исходного сохранённого исследования.');
        const snapshot = snapshotFor(owner, active, campaignId) ?? snapshotFor(owner, source, campaignId);
        if (!snapshot) throw new DirectError('Нет сохранённого справочника; API не вызывался.');
        const provenance = sourceProvenance(source, snapshot, cached);
        const plan = cachedPlan(source, p, snapshot), payload = researchPayload(plan, p.input);
        const judgmentSource = active?.kind === 'rejudge' ? active : active?.derivation?.judgmentRunId ? db.readRun(owner, active.derivation.judgmentRunId, campaignId)?.value : undefined;
        const savedJudgment = judgmentSource?.attempts.find(a=>a.kind==='judge' && a.status==='succeeded');
        if (action === 'reprocess' && savedJudgment) {
          if (hash(savedJudgment.input) !== payload.inputHash) throw new DirectError('Новая оценка относится к другому точному input.');
          applyGrounded(plan,p.input,snapshot.rows,validateGrounded(savedJudgment.result,payload));
        }
        const key = `${action}:${hash([provenance.sourceRunHash, payload.payloadHash, policyHash, snapshot.hash, action==='reprocess' ? savedJudgment?.id : null])}`;
        const previous = db.readRuns(owner, campaignId).find(r => r.key === key);
        if (previous) {
          if (p.activeRunId !== previous.id) { p.activeRunId = previous.id; p.step = 3; p.selection = { ...p.selection, phrases: [], checkedHash: undefined }; saveHere(); }
          return show(200, 'Показан сохранённый результат. Новый запрос не отправлялся.');
        }
        if (action === 'rejudge' && (!intelligence?.groundedJudge || one(form,'rejudgeConsent') !== 'yes')) throw new DirectError('Нужно отдельное согласие на новую оценку; прежние разрешения исчерпаны.');
        const snapshotOwner = db.readRuns(owner, campaignId).find(r=>r.geoSnapshot?.hash===snapshot.hash);
        const run: StrategyRun = { id: randomUUID(), key, kind: action === 'reprocess' ? 'derived' : 'rejudge', input: structuredClone(p.input),
          profileHash: profileHash(p), researchHash: source.researchHash, judgmentHash: judgmentHash(p), status: action === 'reprocess' ? 'complete' : 'running',
          ...(snapshotOwner ? {} : {geoSnapshot:snapshot}), derivation: { ...provenance, geoSnapshotRunId:snapshotOwner?.id, inputHash: payload.inputHash, factsHash: payload.factsHash, mappingHash: hash(payload.input.candidates), ...(action==='reprocess' && savedJudgment ? {judgmentRunId:judgmentSource!.id,judgmentAttemptId:savedJudgment.id,judgmentResponseHash:hash(savedJudgment.result)} : {}) }, plan, attempts: [] };
        p.activeRunId = run.id; p.step = 3; p.selection = { ...p.selection, phrases: [], checkedHash: undefined };
        if (action === 'rejudge') run.attempts.push({ id: randomUUID(), kind: 'judge', input: payload.input, at: new Date().toISOString(), status: 'pending', ...{ contract: { schemaVersion: payload.schemaVersion, promptVersion:payload.promptVersion, promptHash: payload.promptHash, factsHash: payload.factsHash, policyHash, payloadHash: payload.payloadHash, maxOutputTokens:payload.max_tokens,timeoutMs:payload.timeoutMs,responseBytes:payload.responseBytes } } });
        revision = save(owner, p, revision, campaignId, run, current.campaignRevision).revision;
        if (action === 'reprocess') return show(200, 'Сохранённые ответы пересмотрены локально. Новых вызовов0; прежняя модельная оценка не подтверждает новый контракт.');
        const attempt = run.attempts[0];
        try {
          const response = await intelligence!.groundedJudge!(run.input, run.plan.strategy.profile!, payload.input.candidates, meta => Object.assign(attempt,meta));
          attempt.result = response;
          validateGrounded(response, payload);
          attempt.status = 'succeeded'; applyGrounded(run.plan, run.input, snapshot.rows, response); run.status = 'complete';
        } catch (error) { attempt.status = failure(error); attempt.error = error instanceof DirectError ? error.message : 'Ответ нового judge не получен. Повтора нет.'; if (error instanceof DirectError && 'notSent' in error) attempt.notSent = true; run.status = 'stopped'; }
        attempt.finishedAt = new Date().toISOString();db.saveRun(owner, run, 1, campaignId);
        return { status: attempt.status === 'succeeded' ? 200 : 502, view: currentView(), message: attempt.status === 'succeeded' ? 'Новая оценка сохранена. Проверьте и подтвердите итог.' : attempt.error! };
      }
      if (action === 'research' || action === 'continue-research') {
        const errors = { ...validEntry(p), ...readCampaignForm(new URLSearchParams(p.input), 'confirm').errors };
        delete errors.budget; delete errors.period;
        if (Object.keys(errors).length) return show(400, 'Перед платным исследованием исправьте входные данные.', errors);
        if (!p.profile || p.profile.confirmedHash !== profileHash(p)) throw new DirectError('Сначала подтвердите актуальные факты бизнеса.');
        if (!wordstat || !intelligence || !geo) throw new DirectError('Для исследования нужны Wordstat, DeepSeek и справочник регионов. Можно заполнить фразы вручную.');
        if (one(form, 'researchConsent') !== 'yes' || one(form, 'judgeConsent') !== 'yes') throw new DirectError('Подтвердите запросы Wordstat и одну оценку DeepSeek.');
        const groundingIssue = researchGroundingIssue(p);
        if (groundingIssue) throw new DirectError(groundingIssue);
        const regions = await geo(owner), matches = regions.filter(r => r.GeoRegionName.toLocaleLowerCase('ru') === p.input.region.toLocaleLowerCase('ru'));
        if (matches.length !== 1) throw new DirectError('Регион не определён однозначно. Укажите точное название города или региона.');
        const regionId = directId(matches[0].GeoRegionId), rh = researchHash(p, regionId), jh = judgmentHash(p);
        const parent = action === 'continue-research' ? db.readRun(owner, one(form, 'runId'), campaignId)?.value : undefined;
        if (action === 'continue-research' && (!parent || parent.researchHash !== rh || parent.judgmentHash !== jh || parent.status !== 'stopped' || parent.attempts.some(a => a.status === 'unknown' || a.status === 'pending')))
          throw new DirectError('Неизвестный или изменённый запрос не повторяется. Используйте сохранённые данные вручную.');
        const key = `research:${rh}:${jh}${parent ? ':' + parent.id : ''}`;
        const old = db.readRuns(owner, campaignId).find(r => r.key === key);
        if (old) { p.activeRunId = old.id; saveHere(); return show(200, 'Показана сохранённая попытка. Повторной оплаты нет.'); }
        const run: StrategyRun = { id: randomUUID(), key, kind: 'research', startedFromRevision: revision, input: structuredClone(p.input), profileHash: profileHash(p), researchHash: rh,
          judgmentHash: jh, status: 'running', plan: newStrategyPlan(p.input, p.baseCampaignRevision), attempts: [] };
        run.geoSnapshot = geoSnapshot(regions); run.plan.regionId = regionId; run.plan.strategy.profile = structuredClone(p.profile.value);
        confirmStrategy(run.plan, p.profile.value.offers.map(o => o.id));
        const earlier = db.readAllRuns(owner).filter(r => r.kind === 'research' && r.plan.regionId === regionId);
        for (const request of run.plan.strategy.requests) {
          const previous = parent?.plan.strategy.requests.find(r => r.seed === request.seed);
          const cached = earlier.flatMap(r => r.plan.strategy.requests).find(r => r.seed === request.seed && r.phase === 'complete' && Date.now() - Date.parse(r.at!) <= 86400000);
          if (previous) Object.assign(request, structuredClone(previous)); else if (cached) Object.assign(request, structuredClone(cached), { offerId: request.offerId });
        }
        const unknownInputs = db.readAllRuns(owner).flatMap(r => r.attempts).filter(a => a.kind === 'wordstat' && ['pending', 'unknown'].includes(a.status)).map(a => hash(a.input));
        if (run.plan.strategy.requests.some(r => r.phase === 'ready' && unknownInputs.includes(hash({ seed: r.seed, regionId }))))
          throw new DirectError('Результат прежнего Wordstat по этому направлению и региону неизвестен. Смена объявления не разрешает повтор: используйте сохранённые данные вручную.');
        if (parent && !run.plan.strategy.requests.some(r => r.phase === 'ready')) throw new DirectError('Неотправленных направлений больше нет. Сохранённые данные доступны вручную.');
        p.activeRunId = run.id; p.step = 3; revision = save(owner, p, revision, campaignId, run).revision;
        let runRevision = 1;
        const persist = () => { runRevision = db.saveRun(owner, run, runRevision, campaignId); };
        let stop = false;
        for (const request of run.plan.strategy.requests) {
          if (request.phase !== 'ready') continue;
          if (db.readPreparation(owner, campaignId)?.revision !== revision) { stop = true; run.plan.strategy.note = 'Ввод изменился. Неотправленные запросы остановлены.'; break; }
          const attempt: Attempt = { id: randomUUID(), kind: 'wordstat', input: { seed: request.seed, regionId }, at: new Date().toISOString(), status: 'pending' };
          run.attempts.push(attempt); request.phase = 'pending'; request.at = attempt.at; run.plan.wordstatAttempted = true; persist();
          try { request.results = await wordstat(request.seed, regionId); request.phase = 'complete'; request.at = new Date().toISOString(); attempt.status = 'succeeded'; attempt.result = request.results; }
          catch (error) { attempt.status = failure(error); attempt.error = researchFailure('Wordstat', error);
            if (error instanceof DirectError && 'notSent' in error) { attempt.notSent = true; attempt.error = error.message; }
            request.phase = 'failed'; stop = true; }
          attempt.finishedAt = new Date().toISOString(); persist(); if (stop) break;
        }
        run.plan.strategy.candidates = gatherCandidates(run.plan, run.input, regions);
        // A single bounded judgment leaves output-token headroom; the rest remain for manual review.
        const candidates = judgmentCandidates(run.plan).slice(0, 80); let meanings: Meaning[] = []; let grounded: any;
        if (!stop && candidates.length && db.readPreparation(owner, campaignId)?.revision === revision) {
          const attempt: Attempt = { id: randomUUID(), kind: 'judge', input: intelligence.groundedJudge ? groundedPayload(run.input,run.plan.strategy.profile!,candidates).input : { profile: run.plan.strategy.profile, title: run.input.title,
            adText: run.input.adText, region: run.input.region, candidates, limit: 80, version: 'judge-v3' }, at: new Date().toISOString(), status: 'pending' };
          if(intelligence.groundedJudge){const payload=groundedPayload(run.input,run.plan.strategy.profile!,candidates);Object.assign(attempt,{contract:{schemaVersion:payload.schemaVersion,promptVersion:payload.promptVersion,promptHash:payload.promptHash,factsHash:payload.factsHash,policyHash,payloadHash:payload.payloadHash,maxOutputTokens:payload.max_tokens,timeoutMs:payload.timeoutMs,responseBytes:payload.responseBytes}});}
          run.attempts.push(attempt); run.plan.strategy.phase = 'judge-pending'; persist();
          try { if (intelligence.groundedJudge) { grounded = await intelligence.groundedJudge(run.input, run.plan.strategy.profile!, candidates, meta => Object.assign(attempt,meta)); attempt.result = grounded; validateGrounded(grounded,groundedPayload(run.input,run.plan.strategy.profile!,candidates)); } else meanings = validateMeanings({ judgments: await intelligence.judge(run.input, run.plan.strategy.profile!, candidates, meta => Object.assign(attempt, meta)) }, run.plan.strategy.profile!, candidates);
            attempt.status = 'succeeded'; attempt.result = grounded ?? meanings; run.plan.strategy.judgeSource = 'ai'; }
          catch (error) { attempt.status = failure(error); attempt.error = researchFailure('DeepSeek', error);
            if (error instanceof DirectError && 'notSent' in error) { attempt.notSent = true; attempt.error = error.message; } stop = true; }
          attempt.finishedAt = new Date().toISOString(); persist();
        }
        if (grounded && !stop) applyGrounded(run.plan, run.input, regions, grounded); else applyMeanings(run.plan, meanings, researchEvaluation(run)); run.plan.strategy.evaluated = grounded?.judgments.length ?? meanings.length;
        run.plan.source = run.plan.strategy.requests.some(r => r.phase === 'complete') ? 'wordstat' : 'business'; run.plan.notice = wordstatNotice;
        run.plan.strategy.phase = 'complete'; run.status = stop ? 'stopped' : 'complete'; persist();
        return { status: 200, view: currentView(), message: stop ? 'Исследование неполное. Полученные ответы сохранены; проверьте фразы вручную.' : 'Исследование сохранено. Проверьте выбранные фразы.' };
      }
      if (action === 'offer') {
        const { errors } = readCampaignForm(new URLSearchParams(p.input), 'confirm');
        if (p.guided && p.targetCpa && targetCpaInKopecks(p.targetCpa) === undefined)
          (errors as Record<string, string>).targetCpa = 'Укажите положительную сумму в рублях с точностью до копеек.';
        if (!p.guided) { delete errors.budget; delete errors.period; }
        else if (!errors.budget && !errors.period && Number(p.input.budget) < minimumPeriodBudget(Number(p.input.period)))
          errors.budget = `На ${p.input.period} дней нужно не менее ${minimumPeriodBudget(Number(p.input.period))} ₽.`;
        if (Object.keys(errors).length) return show(400, 'Исправьте поля объявления.', errors);
        if (p.profile?.confirmedHash !== profileHash(p)) throw new DirectError('Подтвердите актуальное понимание бизнеса.');
        const run = db.readRun(owner, p.activeRunId, campaignId)?.value;
        const usable = run && ['research','derived','rejudge'].includes(run.kind) && run.profileHash === profileHash(p) && run.judgmentHash === judgmentHash(p);
        const selected = form.getAll('selected');
        const additional = splitPhraseList(one(form, 'phrases'));
        const candidates = usable ? run.plan.candidates : [];
        if (selected.some(s => !candidates.some(c => c.phrase === s))) throw new DirectError('Выбранный список относится к другому исследованию.');
        try { p.selection.phrases = readPhrases([...selected, ...additional]); }
        catch (error) {
          if (!(error instanceof DirectError)) throw error;
          return show(409, 'Исправьте поисковые фразы.', { phrases: error.message });
        }
        const negatives = [...splitPhraseList(one(form, 'negatives')), ...p.profile.value.exclusions.map(x => x.phrase)];
        try { p.selection.negatives = readNegativePhrases([...new Map(negatives.map(s => [phraseKey(s), s])).values()]); }
        catch (error) {
          if (!(error instanceof DirectError)) throw error;
          return show(409, 'Исправьте минус-фразы.', { negatives: error.message });
        }
        if (p.selection.phrases.some(s => run?.plan.strategy.candidates.some(c => c.phrase === s && c.decision === 'exclude') && usable)) throw new DirectError('Исключённая фраза не допускается к объявлению.');
        if (p.selection.negatives.some(n => p.selection.phrases.some(s => n.split(' ').every(w => s.split(' ').includes(w)))))
          return show(409, 'Исправьте минус-фразы.', { negatives: 'Исключение перекрывает выбранную фразу. Уберите его или измените список фраз для показа.' });
        const snapshot = snapshotFor(owner, run, campaignId);
        const matches = snapshot?.rows.filter(region => region.GeoRegionName.toLocaleLowerCase('ru') === p.input.region.toLocaleLowerCase('ru'));
        if (snapshot && matches?.length === 1 && p.selection.phrases.some(phrase => geographyGuard(phrase, String(matches[0].GeoRegionId), snapshot.rows).status === 'foreign'))
          throw new DirectError('Фраза содержит доказанную чужую географию.');
        const automatic = !additional.length && automaticSelection(p, run);
        const reviewed = p.selection.source === 'manual' && p.selection.checkedHash === selectionHash(p);
        if (!automatic && !reviewed && one(form, 'manualReview') !== 'yes') {
          return show(409, 'Подтвердите проверку фраз перед переходом.', { manualReview: 'Отметьте галочку после проверки фраз для показа и исключений.' });
        }
        if (p.guided && (!p.directStartDate || p.directStartDate <= directCalendarDate())) p.directStartDate = directCalendarDate(7);
        p.selection.source = automatic ? 'strategy' : 'manual'; p.selection.checkedHash = selectionHash(p); p.step = 4; saveHere();
        return show(200, 'Предложение сохранено. Проверьте и подтвердите весь план.');
      }
      if (action === 'confirm') {
        if (one(form, 'confirmPlan') !== 'yes') throw new DirectError('Подтвердите сводку плана.');
        const errors = { ...validEntry(p, true), ...readCampaignForm(new URLSearchParams(p.input), 'confirm').errors };
        if (Object.keys(errors).length) return show(400, 'Исправьте обязательные поля.', errors);
        if (p.guided && (!guidedName(p) || !p.directStartDate || p.directStartDate <= directCalendarDate() ||
          (p.targetCpa && targetCpaInKopecks(p.targetCpa) === undefined) ||
          Number(p.input.budget) < minimumPeriodBudget(Number(p.input.period))))
          throw new DirectError('Проверьте название, бюджет и даты на предыдущем шаге.');
        if (!p.profile || p.profile.confirmedHash !== profileHash(p)) throw new DirectError('Понимание бизнеса требует подтверждения.');
        const ownerProfile = p.profile.origin === 'manual' || p.profile.origin === 'mixed';
        validateProfile(p.profile.value, p.input.description, ownerProfile ? 'owner' : 'description');
        if (!p.selection.phrases.length || p.selection.checkedHash !== selectionHash(p)) throw new DirectError('Список фраз или объявление изменились. Проверьте рекламное предложение.');
        // Commit requires the exact stored workspace, never a hidden form's unpersisted replacement.
        if (hash(p) !== hash(before.value)) throw new DirectError('Сначала сохраните внесённые изменения.');
        let result: CampaignPlan | undefined;
        const run = db.readRun(owner, p.activeRunId, campaignId)?.value;
        if (p.selection.source === 'strategy' && !automaticSelection(p, run)) throw new DirectError('Автоматический список устарел или изменился. Вернитесь к предложению и проверьте его как ручной либо обновите исследование.');
        if (run?.profileHash === profileHash(p) && run.judgmentHash === judgmentHash(p) && p.selection.phrases.some(s => run.plan.strategy.candidates.some(c => c.phrase === s && c.decision === 'exclude')))
          throw new DirectError('В списке есть исключённая фраза. Проверьте рекламное предложение.');
        const ok = db.saveCampaign(owner, p.input, p.baseCampaignRevision, actor, savedRevision => {
          const checkedRegion = run && ['research','derived','rejudge'].includes(run.kind) && run.profileHash === profileHash(p) && run.judgmentHash === judgmentHash(p)
            ? run.plan.regionId : undefined;
          result = db.commitPlan(owner, p, revision, savedRevision, checkedRegion, campaignId);
          const projected = run && ['research','derived','rejudge'].includes(run.kind) && p.selection.source === 'strategy' ? structuredClone(run.plan) : {
            id: result!.id, revision: savedRevision, offer: p.input.title, region: p.input.region, regionId: '', at: result!.confirmedAt, source: 'business' as const,
            wordstatAttempted: false, notice: 'Ручной список. Спрос и частотность не проверены.', candidates: p.selection.phrases.map(phrase => ({ phrase, source: 'business' as const, count: null, selected: true, reason: 'Проверено владельцем вручную.' })), selectionVersion: 3, manualSelectionConfirmed: true };
          projected.policyHash = policyHash;
          projected.id = result!.id; projected.revision = savedRevision;
          projected.candidates.forEach(c => { c.selected = p.selection.phrases.includes(c.phrase); });
          db.savePhrasePlan(owner, projected, campaignId);
        }, campaignId);
        if (!ok) throw new DirectError('Объявление изменилось в другой вкладке. Подтверждение не записано.');
        return { status: 200, view: currentView(), message: `План подтверждён. Рекламные объекты не создавались. Версия ${result!.preparationRevision}.` };
      }
      return show(400, 'Действие подготовки не поддерживается.');
    } catch (error) {
      if (error instanceof PreparationConflict) return conflict(error.message);
      return show(error instanceof DirectError ? 409 : 500, error instanceof DirectError ? error.message : 'Не удалось завершить подготовку. Сохранённые ответы доступны; автоматического повтора нет.');
    }
  }
  return { view, action };
}
