/**
 * @file Backup & storage in the study window: how full this browser's storage is, removing
 * screenshots the vault already has, and when the last full backup was made (the rules are in
 * storage-care.js). One quiet line in the library says when a month has gone by without a backup.
 */
import { formatNumber, locale, t, tn } from '../shared/i18n.js';
import {
  deleteAsset,
  get,
  getAsset,
  jobs,
  put,
  sessions,
  storageHealth,
  withLibraryLock
} from '../library/db.js';
import { permissionState, vaultFile } from '../library/vault.js';
import {
  VAULT_IMAGES,
  backupDue,
  findSavedImages,
  removeSavedImages,
  vaultImagePath
} from '../library/storage-care.js';

/**
 * A size as megabytes in the interface's language.
 *
 * @param {number} bytes The size.
 * @returns {string} Such as `3.2 MB`.
 */
const megabytes = bytes =>
  t('{size} MB', {
    // Never "0 MB" for a small image.
    size: formatNumber(Math.max(bytes / 1048576, 0.1), {
      maximumFractionDigits: bytes < 10 * 1048576 ? 1 : 0
    })
  });

/**
 * Wires Backup & storage and returns what the notes need for screenshots that live only in the
 * vault.
 *
 * @param {object} api What the study window provides.
 * @param {(id: string) => HTMLElement} api.$ Element by id.
 * @param {() => import('../shared/types.js').Settings} api.settings The saved preferences.
 * @param {() => import('../shared/types.js').Lesson|null} api.session The open lesson.
 * @param {() => FileSystemDirectoryHandle|null} api.vault The connected vault folder.
 * @param {() => string} api.vaultId Its id.
 * @param {() => Promise<void>} api.redraw Draws the open lesson again.
 * @returns {{ refresh: () => Promise<void>,
 *   vaultImage: (frame: import('../shared/types.js').Frame) => Promise<File|null>,
 *   missingText: (frame: import('../shared/types.js').Frame) => Promise<string> }} The calls for
 *   the rest of the window.
 */
export function setupStoragePanel(api) {
  const { $ } = api,
    store = { deleteAsset, get, getAsset, jobs, put, sessions, withLibraryLock };
  let found = null;

  /**
   * What storage-care.js needs to check a saved file in the vault connected now.
   *
   * @returns {object} The vault's id, the settings and a `file(path)` reader.
   */
  const options = () => {
    const handle = api.vault();
    return {
      vaultId: api.vaultId(),
      settings: api.settings(),
      file: path => vaultFile(handle, path)
    };
  };
  /**
   * Puts the remove-screenshots question away and says `text` in its place.
   *
   * @param {string} [text] The status line; empty clears it.
   */
  function closeConfirm(text = '') {
    found = null;
    $('imageConfirm').hidden = true;
    $('findSavedImages').hidden = false;
    $('imageStatus').textContent = text;
  }

  /** Draws the storage meter and the last backup, each time the dialog opens. */
  async function show() {
    closeConfirm();
    const [{ usage = 0, quota = 0 }, last] = await Promise.all([
      storageHealth(),
      get('last-backup')
    ]);
    const meter = $('storageMeter');
    meter.hidden = !quota;
    if (quota) {
      meter.max = quota;
      meter.high = quota * 0.85;
      meter.optimum = 0;
      meter.value = usage;
    }
    $('lastBackup').textContent = last?.date
      ? tn(
          last.lessons || 0,
          {
            one: 'Last full backup: {date}, {n} lesson.',
            other: 'Last full backup: {date}, {n} lessons.'
          },
          {
            date: new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(
              new Date(last.date)
            )
          }
        )
      : t('No full backup made yet.');
  }
  $('openRecovery').addEventListener('click', () => void show().catch(() => {}));

  /**
   * A click handler that shows an action's error in the screenshot status line.
   *
   * @param {() => Promise<void>} action The work of the button.
   * @returns {() => Promise<void>} The handler.
   */
  const act = action => async () => {
    try {
      await action();
    } catch (error) {
      closeConfirm(error.message);
    }
  };
  $('findSavedImages').addEventListener(
    'click',
    act(async () => {
      const handle = api.vault();
      if (!handle) return closeConfirm(t('Connect your vault first.'));
      if ((await permissionState(handle)) !== 'granted')
        return closeConfirm(t('Choose Reconnect vault first, so Lectrail can check the files.'));
      $('imageStatus').textContent = t('Comparing each screenshot with its file in the vault…');
      const result = await findSavedImages(store, options());
      if (!result.images)
        return closeConfirm(
          t(
            'Nothing to remove. Only screenshots of finished, saved notes can go, once their files are in this vault.'
          )
        );
      found = result;
      $('imageStatus').textContent = '';
      $('imageConfirmText').textContent = tn(
        result.images,
        {
          one: 'Remove {n} screenshot ({size}) from this browser? Its file stays in “{vault}”.',
          other: 'Remove {n} screenshots ({size}) from this browser? Their files stay in “{vault}”.'
        },
        { n: result.images, size: megabytes(result.bytes), vault: handle.name }
      );
      $('findSavedImages').hidden = true;
      $('imageConfirm').hidden = false;
      $('imageConfirmNo').focus();
    })
  );
  $('imageConfirmNo').addEventListener('click', () => {
    closeConfirm(t('Nothing was removed.'));
    $('findSavedImages').focus();
  });
  $('imageConfirmYes').addEventListener(
    'click',
    act(async () => {
      if (!found) return;
      const { lessons } = found;
      closeConfirm();
      const removed = await removeSavedImages(store, lessons, options());
      await show();
      $('imageStatus').textContent = tn(
        removed.images,
        {
          one: 'Removed {n} screenshot, {size}. Lectrail shows it from your vault.',
          other: 'Removed {n} screenshots, {size}. Lectrail shows them from your vault.'
        },
        { n: removed.images, size: megabytes(removed.bytes) }
      );
      $('findSavedImages').focus();
    })
  );

  // The line in the library, drawn only when it appears or goes.
  $('reminderBackup').addEventListener('click', () => {
    $('openRecovery').click();
  });
  /** Shows the backup line in the library while a backup is due. */
  async function remind() {
    $('backupReminder').hidden = !backupDue(await sessions(true), await get('last-backup'));
  }

  let readable = null;
  /**
   * Draws the notes again when the vault becomes readable, so removed screenshots come back from it
   * on Reconnect vault.
   */
  async function followVault() {
    const handle = api.vault(),
      now = !!handle && (await permissionState(handle)) === 'granted';
    if (now && readable === false && document.querySelector('.image-missing')) await api.redraw();
    readable = now;
  }

  /**
   * Where a removed screenshot is in the connected vault.
   *
   * @param {import('../shared/types.js').Frame} frame The screenshot.
   * @returns {Promise<string>} The path, or '' when this vault doesn't have it.
   */
  const pathOf = async frame =>
    vaultImagePath(await get(VAULT_IMAGES), frame, api.session(), api.vaultId());
  return {
    async refresh() {
      await Promise.all([remind(), followVault()]);
    },
    // A removed screenshot, read from the vault: its file, or null.
    async vaultImage(frame) {
      const path = await pathOf(frame),
        handle = api.vault();
      if (!path || !handle || (await permissionState(handle)) !== 'granted') return null;
      return vaultFile(handle, path).catch(() => null);
    },
    // What stands in the place of a removed screenshot that can't be read now, or ''.
    async missingText(frame) {
      return (await get(VAULT_IMAGES))?.[frame.assetKey]
        ? t('This screenshot is in your vault. Reconnect the vault to see it here.')
        : '';
    }
  };
}
