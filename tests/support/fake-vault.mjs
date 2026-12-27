/**
 * @file A vault folder as the File System Access API shows it, held in memory for the unit tests.
 */
/**
 * A directory handle. A folder exists once created, opening one that doesn't, without `create`,
 * fails as Chrome's does, and a file can be removed.
 */
export class Vault {
  constructor(files = new Map(), dirs = new Set(['']), path = '') {
    this.files = files;
    this.dirs = dirs;
    this.path = path;
    this.name = 'vault';
  }
  async queryPermission() {
    return 'granted';
  }
  async getDirectoryHandle(name, options = {}) {
    const path = this.path + name + '/';
    if (!this.dirs.has(path)) {
      if (!options.create) throw Object.assign(Error('Not found'), { name: 'NotFoundError' });
      this.dirs.add(path);
    }
    return new Vault(this.files, this.dirs, path);
  }
  // The names in the folder, as a handle's keys() gives them.
  async *keys() {
    const inside = [...this.dirs, ...this.files.keys()].filter(
      path => path !== this.path && path.startsWith(this.path)
    );
    yield* new Set(inside.map(path => path.slice(this.path.length).split('/')[0]));
  }
  async getFileHandle(name, options = {}) {
    const path = this.path + name,
      files = this.files;
    if (!options.create && !files.has(path))
      throw Object.assign(Error('Not found'), { name: 'NotFoundError' });
    return {
      getFile: async () => new Blob([files.get(path)]),
      createWritable: async () => ({
        write: async data => files.set(path, data),
        close: async () => {},
        abort: async () => {}
      })
    };
  }
  async removeEntry(name) {
    const path = this.path + name;
    if (!this.files.delete(path))
      throw Object.assign(Error('Not found'), { name: 'NotFoundError' });
  }
  // A file put there by something else, such as Obsidian, with its folders.
  put(path, text) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) this.dirs.add(parts.slice(0, i).join('/') + '/');
    this.files.set(path, text);
  }
  paths() {
    return [...this.files.keys()].sort();
  }
}
