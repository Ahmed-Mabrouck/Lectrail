/**
 * @file First-run setup: five short steps in the study window, on a fresh install and again
 * whenever the learner asks for them. It is a part of the page, not a dialog: it takes no focus,
 * covers nothing and can be left at any step.
 *
 * It keeps no setting of its own. The vault is chosen with Change vault's own picker, the key,
 * credit and reset day in Preferences → AI notes (the one place that stores a key), and the service
 * and note mode are saved the way Preferences saves them. WELCOME_RECORD only remembers how far the
 * learner got. The rules are pure functions with unit tests; setupWelcome() draws them.
 */
import { t } from '../shared/i18n.js';
import { capUsd } from '../shared/settings.js';

/**
 * The key in the `records` store, left out of backups:
 * `{ state: 'started' | 'done', chosen: { service, mode }, skipped: [step] }`.
 */
export const WELCOME_RECORD = 'welcome';
/** The five steps, in the order they are shown. */
export const STEPS = Object.freeze(['vault', 'service', 'key', 'mode', 'sample']);

/**
 * Whether the steps show by themselves: never for someone who has lessons, and otherwise only on a
 * fresh install or when they were started and not finished.
 *
 * @param {object} found What is stored.
 * @param {object} [found.record] The WELCOME_RECORD.
 * @param {boolean} found.stored Whether settings were saved.
 * @param {number} found.lessons How many lessons there are, Trash included.
 * @param {string} found.vault The vault's name, or empty.
 * @param {boolean} found.key Whether any API key is saved.
 * @returns {boolean} True when the panel should open.
 */
export function welcomeDue(found) {
  if (found.lessons > 0 || found.record?.state === 'done') return false;
  if (found.record?.state === 'started') return true;
  return !found.stored && !found.vault && !found.key;
}

/**
 * Each step's state, from what is stored.
 *
 * @param {object} now What is stored now.
 * @param {import('../shared/types.js').Settings} now.settings The saved preferences.
 * @param {object} [now.record] The WELCOME_RECORD.
 * @param {string} now.vault The vault's name, or empty.
 * @param {{ claude?: boolean, openai?: boolean }} [now.keys] Which services have a key.
 * @param {boolean} now.sample Whether the sample lecture was opened.
 * @returns {{ key: string, state: 'done'|'skipped'|'todo' }[]} One per step, in order.
 */
export function stepStates({ settings, record, vault, keys = {}, sample }) {
  const chosen = record?.chosen || {},
    provider = settings.provider,
    done = {
      vault: !!vault,
      service: !!chosen.service || !!keys[provider],
      key: !!keys[provider] && capUsd(settings, provider) > 0,
      mode: settings.noteMode !== 'off' || !!chosen.mode,
      sample: !!sample
    };
  return STEPS.map(key => ({
    key,
    state: done[key] ? 'done' : record?.skipped?.includes(key) ? 'skipped' : 'todo'
  }));
}
/**
 * The step to open: the first one neither done nor skipped.
 *
 * @param {{ key: string, state: string }[]} states From stepStates.
 * @returns {string} The step's key, or empty when none is left.
 */
export const nextStep = states => states.find(s => s.state === 'todo')?.key || '';

/**
 * The first AI step still missing, for Turn on AI notes.
 *
 * @param {{ key: string, state: string }[]} states From stepStates.
 * @returns {string} `service`, `key`, or `mode` when both are done.
 */
export const aiStep = states =>
  states.find(s => ['service', 'key'].includes(s.key) && s.state !== 'done')?.key || 'mode';

/**
 * Draws the steps and wires their buttons.
 *
 * @param {object} ctx What the study window provides.
 * @param {(id: string) => HTMLElement} ctx.$ Element by id.
 * @param {() => Promise<object>} ctx.read What is stored now, for welcomeDue and stepStates.
 * @param {(fields: (record: object) => object) => Promise<void>} ctx.keep Merges into
 *   WELCOME_RECORD.
 * @param {(changes: object) => Promise<void>} ctx.save Saves settings (settings-store.js
 *   saveChanges), then the window follows.
 * @param {(settings: object) => string} ctx.hourly The expected cost per hour, as a sentence.
 * @param {(id: string) => void} ctx.preferences Opens Preferences at a control.
 * @param {() => void} ctx.chooseVault Opens the folder picker.
 * @param {(text: string, error?: boolean) => void} ctx.status The status line.
 * @returns {object} `refresh()`, `show(options)`, `hide()`, `shown()`, `start()` and `turnOnAi()`.
 */
export function setupWelcome(ctx) {
  const { $ } = ctx,
    panel = $('welcomePanel'),
    step = key => panel.querySelector(`[data-step="${key}"]`);
  let open = '',
    shown = false;

  const words = { done: t('Done'), skipped: t('Skipped'), todo: '' };
  /**
   * Opens one step and closes the others.
   *
   * @param {string} key The step, or empty to close them all.
   */
  function expand(key) {
    open = key;
    for (const name of STEPS) {
      const on = name === key;
      step(name).querySelector('.step-title').setAttribute('aria-expanded', String(on));
      step(name).querySelector('.step-body').hidden = !on;
    }
  }
  /** Draws the states. It never moves focus and never closes the step that is open. */
  async function refresh() {
    if (!shown) return;
    const now = await ctx.read(),
      states = stepStates(now);
    for (const { key, state } of states) {
      const li = step(key),
        mark = state === 'done' ? '✓' : '';
      li.dataset.done = String(state === 'done');
      if (li.querySelector('.check-mark').textContent !== mark)
        li.querySelector('.check-mark').textContent = mark;
      if (li.querySelector('.step-state').textContent !== words[state])
        li.querySelector('.step-state').textContent = words[state];
    }
    const { settings, record, vault, keys = {} } = now,
      service = settings.provider === 'openai' ? 'OpenAI' : 'Claude',
      picked = record?.chosen?.service || keys[settings.provider];
    for (const radio of panel.querySelectorAll('[name=welcomeService]'))
      radio.checked = !!picked && radio.value === settings.provider;
    for (const radio of panel.querySelectorAll('[name=welcomeMode]'))
      radio.checked = radio.value === settings.noteMode;
    $('welcomeVaultState').textContent = vault ? t('Connected: {name}', { name: vault }) : '';
    $('welcomeKeyState').textContent = keys[settings.provider]
      ? capUsd(settings, settings.provider) > 0
        ? t('{service} key and budget saved.', { service })
        : t('{service} key saved. Enter your credit too: AI notes wait for it.', { service })
      : '';
    $('welcomeModeCost').textContent = ctx.hourly(settings);
    $('welcomeKey').textContent = t('Add the {service} key and budget', { service });
  }
  /**
   * Opens the panel at a step.
   *
   * @param {object} [options] Where to open.
   * @param {string} [options.at] The step; by default the first still to do.
   * @param {boolean} [options.focus] Scroll to the panel and move the focus there.
   */
  async function show({ at = '', focus = false } = {}) {
    shown = true;
    panel.hidden = false;
    await refresh();
    expand(at || nextStep(stepStates(await ctx.read())) || 'sample');
    if (focus) {
      panel.scrollIntoView({ block: 'start' });
      (at ? step(at).querySelector('.step-title') : $('welcomeTitle')).focus();
    }
  }
  /** Puts the panel away. */
  function hide() {
    shown = false;
    panel.hidden = true;
  }
  /**
   * Opens the next step still to do, after one was done or skipped.
   *
   * @param {string} from The step just finished.
   * @param {boolean} moved The learner pressed a button here, so focus goes to the step that opens
   *   instead of being lost with the button.
   */
  async function advance(from, moved) {
    await refresh();
    const states = stepStates(await ctx.read()),
      after = states.slice(STEPS.indexOf(from) + 1),
      next = nextStep(after) || nextStep(states) || 'sample';
    expand(next);
    if (moved) step(next).querySelector('.step-title').focus();
  }
  /**
   * An event handler that shows an action's error on the status line.
   *
   * @param {(event: Event) => Promise<void>} action The work.
   * @returns {(event: Event) => Promise<void>} The handler.
   */
  const act = action => async event => {
    try {
      await action(event);
    } catch (error) {
      ctx.status(error.message, true);
    }
  };

  for (const key of STEPS) {
    step(key)
      .querySelector('.step-title')
      .addEventListener('click', () => expand(open === key ? '' : key));
    step(key)
      .querySelector('[data-skip]')
      ?.addEventListener(
        'click',
        act(async () => {
          await ctx.keep(record => ({ skipped: [...new Set([...(record.skipped || []), key])] }));
          await advance(key, true);
        })
      );
  }
  $('welcomeVault').addEventListener(
    'click',
    act(async () => {
      await ctx.keep(() => ({}));
      ctx.chooseVault();
    })
  );
  for (const radio of panel.querySelectorAll('[name=welcomeService]'))
    radio.addEventListener(
      'change',
      act(async () => {
        await ctx.keep(record => ({ chosen: { ...record.chosen, service: true } }));
        await ctx.save({ form: {}, ai: { provider: radio.value } });
        await refresh();
      })
    );
  for (const radio of panel.querySelectorAll('[name=welcomeMode]'))
    radio.addEventListener(
      'change',
      act(async () => {
        await ctx.keep(record => ({ chosen: { ...record.chosen, mode: true } }));
        await ctx.save({ form: { noteMode: radio.value }, ai: {} });
        await refresh();
      })
    );
  $('welcomeServiceNext').addEventListener(
    'click',
    act(async () => {
      // Going on without a choice skips the step; the setting stays as it is.
      if (!panel.querySelector('[name=welcomeService]:checked'))
        await ctx.keep(record => ({
          skipped: [...new Set([...(record.skipped || []), 'service'])]
        }));
      await advance('service', true);
    })
  );
  $('welcomeModeNext').addEventListener(
    'click',
    act(async () => {
      await ctx.keep(record => ({ chosen: { ...record.chosen, mode: true } }));
      await advance('mode', true);
    })
  );
  $('welcomeKey').addEventListener(
    'click',
    act(async () => {
      await ctx.keep(() => ({}));
      const { settings, keys = {} } = await ctx.read();
      ctx.preferences(`${settings.provider}-${keys[settings.provider] ? 'credit' : 'key'}`);
    })
  );
  for (const id of ['welcomeClose', 'welcomeFinish'])
    $(id).addEventListener(
      'click',
      act(async () => {
        await ctx.keep(() => ({ state: 'done' }));
        hide();
        $('openWelcome').focus();
        ctx.status(
          t(
            'Setup closed. Open a lesson, then click Lectrail’s toolbar icon. Set up Lectrail, at the bottom, brings the steps back.'
          )
        );
      })
    );
  return {
    refresh,
    show,
    hide,
    shown: () => shown,
    // Shows the steps by themselves when they are due (welcomeDue).
    async start() {
      if (welcomeDue(await ctx.read())) await show();
    },
    async turnOnAi() {
      await show({ at: aiStep(stepStates(await ctx.read())), focus: true });
    }
  };
}
