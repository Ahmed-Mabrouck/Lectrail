/**
 * @file The Redraft notes dialog: choose the note mode, the AI service and whether the cleanup pass
 * runs, read the estimated cost, then confirm. Nothing is sent before the confirm. The estimate is
 * scaled to the lecture's evidence (note-cost.js estimateRedraft); the key and budget rules are the
 * ones live notes follow, so a missing key or credit is said here first and again by the runner if
 * it changes before the calls start (ai-runner.js).
 */
import { assertBudget, get } from '../library/db.js';
import { keyStatus } from '../shared/keys.js';
import { codeShare } from '../ai/escalation.js';
import { effectiveSettings } from '../library/knowledge.js';
import { estimateRedraft, redraftLabel, requestSeconds } from '../ai/note-cost.js';
import { REDRAFT_MODES, evidenceOf, redraftBlock } from '../ai/redraft.js';
import { readSettings } from '../shared/settings-store.js';
import { t, tn } from '../shared/i18n.js';

const SERVICES = { claude: 'Claude', openai: 'OpenAI' };
/**
 * A cost estimate in words.
 *
 * @param {number} usd US dollars.
 * @returns {string} Such as `$0.42`, or "less than $0.01".
 */
const money = usd => (usd < 0.01 ? t('less than $0.01') : `$${usd.toFixed(usd < 10 ? 2 : 1)}`);
const MODE_NAMES = { realtime: t('Real-time'), hybrid: t('Hybrid'), interval: t('Interval') };

/**
 * The line shown above the confirm button.
 *
 * @param {{ priced: boolean, missing: string[], calls: number, usd: number }} estimate From
 *   estimateRedraft.
 * @param {string} service The AI service's name.
 * @returns {string} The estimated cost, or that a model has no price.
 */
function estimateLine(estimate, service) {
  if (!estimate.priced)
    return t(
      'No price is set for {models}, so the cost can’t be estimated. Add it under AI notes in Preferences.',
      { models: estimate.missing.join(', ') }
    );
  return tn(
    estimate.calls,
    {
      one: 'Estimated cost: {cost} for about {n} AI call on {service}. It is a guide, scaled to this lecture’s play time, captions and screenshots.',
      other:
        'Estimated cost: {cost} for about {n} AI calls on {service}. It is a guide, scaled to this lecture’s play time, captions and screenshots.'
    },
    { n: estimate.calls, cost: money(estimate.usd), service }
  );
}

/**
 * Wires the Redraft notes button and its dialog.
 *
 * @param {object} ctx What the study window provides.
 * @param {(id: string) => HTMLElement} ctx.$ Element by id.
 * @param {() => import('../shared/types.js').Lesson|null} ctx.session The open lesson.
 * @param {() => boolean} ctx.recording Whether that lesson is being recorded.
 * @param {(command: string, data: object) => Promise<*>} ctx.engine Sends the capture engine a
 *   command.
 * @param {(text: string, error?: boolean) => void} ctx.status The status line.
 * @returns {{ update: () => void }} `update` turns the button on when the open lesson can be
 *   redrafted.
 */
export function setupRedraft(ctx) {
  const { $ } = ctx;
  let choice = null;

  /**
   * Draws everything the dialog shows for the current choices, sets the confirm button and keeps
   * the choice it would send.
   */
  async function refresh() {
    const lesson = ctx.session(),
      mode = $('redraftMode').value,
      provider = $('redraftProvider').value,
      cleanup = $('redraftCleanup').checked,
      settings = await readSettings(),
      effective = effectiveSettings(settings, lesson, (await get('profiles')) || {}),
      evidence = evidenceOf(lesson),
      models = settings.models[provider],
      chosen = { ...effective, noteMode: mode, provider, cleanupPass: cleanup },
      estimate = estimateRedraft(chosen, {
        seconds: evidence.duration,
        cueChars: evidence.cueChars,
        frames: evidence.sentFrames,
        code: chosen.codeEscalation ? codeShare(evidence, requestSeconds(chosen)) : null
      });
    const list = [
      mode === 'interval'
        ? t('Interval notes {model}', { model: models.interval })
        : t('drafts {model}', { model: models.draft }),
      mode === 'hybrid' && !cleanup ? t('rewrites {model}', { model: models.interval }) : '',
      effective.codeEscalation ? t('code on screen {model}', { model: models.escalation }) : '',
      cleanup ? t('cleanup {model}', { model: models.cleanup }) : ''
    ]
      .filter(Boolean)
      .join(', ');
    $('redraftModels').textContent = t(
      '{service} models: {list}. Change them under AI notes in Preferences.',
      { service: SERVICES[provider], list }
    );
    let blocked = '',
      line = estimateLine(estimate, SERVICES[provider]);
    if (!(await keyStatus())[provider])
      blocked = t('Add a {service} API key under AI notes in Preferences to redraft with it.', {
        service: SERVICES[provider]
      });
    else
      try {
        const budget = await assertBudget(settings, provider);
        if (budget.spent + estimate.usd > budget.cap)
          line += ` ${t(
            'This may reach your {service} monthly cap ({cap}, {spent} used); AI then pauses and the redraft waits.',
            {
              service: SERVICES[provider],
              cap: `$${budget.cap.toFixed(2)}`,
              spent: `$${budget.spent.toFixed(2)}`
            }
          )}`;
      } catch (error) {
        blocked = error.message;
      }
    $('redraftEstimate').textContent = line;
    $('redraftBlocked').textContent = blocked;
    $('redraftStart').disabled = !!blocked;
    $('redraftStart').textContent = redraftLabel(estimate);
    choice = { mode, provider, cleanup };
  }

  $('redraftNotes').addEventListener('click', async () => {
    try {
      const lesson = ctx.session(),
        block = redraftBlock(lesson, { recording: ctx.recording() });
      if (block) return ctx.status(block, true);
      const settings = await readSettings(),
        effective = effectiveSettings(settings, lesson, (await get('profiles')) || {});
      // The lecture's own mode and service, and the cleanup setting, are the starting choices.
      $('redraftMode').value = REDRAFT_MODES.includes(effective.noteMode)
        ? effective.noteMode
        : 'hybrid';
      $('redraftProvider').value = settings.provider;
      $('redraftCleanup').checked = !!settings.cleanupPass;
      await refresh();
      $('redraftDialog').showModal();
    } catch (error) {
      ctx.status(error.message, true);
    }
  });
  for (const id of ['redraftMode', 'redraftProvider', 'redraftCleanup'])
    $(id).addEventListener('change', () => void refresh().catch(e => ctx.status(e.message, true)));
  $('redraftForm').addEventListener('submit', async event => {
    event.preventDefault();
    if ($('redraftStart').disabled) return;
    $('redraftStart').disabled = true;
    try {
      await ctx.engine('redraft', { redraft: choice });
      $('redraftDialog').close();
      ctx.status(
        t(
          'Redrafting in {mode} with {service}. Follow it in Activity. The current notes stay until it finishes.',
          {
            mode: MODE_NAMES[choice.mode] || choice.mode,
            service: SERVICES[choice.provider]
          }
        )
      );
    } catch (error) {
      ctx.status(error.message, true);
      $('redraftBlocked').textContent = error.message;
    } finally {
      $('redraftStart').disabled = false;
    }
  });
  return {
    // Whether the open lesson can be redrafted, for the button.
    update: () => {
      $('redraftNotes').disabled = !!redraftBlock(ctx.session(), { recording: ctx.recording() });
    }
  };
}
