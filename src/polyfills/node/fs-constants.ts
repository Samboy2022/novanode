/**
 * `fs.constants` (10 §4, S6.2).
 *
 * Copied from Linux `fcntl.h` / `unistd.h` values because `process.platform === 'linux'`: packages
 * compare `fs.constants.O_RDWR` against a value they read elsewhere (e.g. from a config file), so
 * these must be the Linux numbers, not whatever the host OS uses.
 */

/** `fs.constants` (Linux values). */
export const fsConstants = {
  // Access modes (access(2))
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,

  // open(2) flags
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  O_CREAT: 64,
  O_EXCL: 128,
  O_NOCTTY: 256,
  O_TRUNC: 512,
  O_APPEND: 1024,
  O_DIRECTORY: 65_536,
  O_NOATIME: 262_144,
  O_NOFOLLOW: 131_072,
  O_SYNC: 1_052_672,
  O_DSYNC: 4096,
  O_SYMLINK: 524_288,
  O_DIRECT: 16_384,
  O_NONBLOCK: 2048,

  // copy_file_range(2) flags
  COPYFILE_EXCL: 1,
  COPYFILE_FICLONE: 2,
  COPYFILE_FICLONE_FORCE: 4,

  // lchmod / lutimes support (Linux: not available, Node reports false)
  UV_FS_SYMLINK_DIR: 1,
  UV_FS_SYMLINK_JUNCTION: 2,
  UV_FS_COPYFILE_EXCL: 1,
  UV_FS_COPYFILE_FICLONE: 2,
  UV_FS_COPYFILE_FICLONE_FORCE: 4,

  // fdatasync / fsync are exposed as functions; these mirror the uv flags
  UV_DIRENT_UNKNOWN: 0,
  UV_DIRENT_FILE: 1,
  UV_DIRENT_DIR: 2,
  UV_DIRENT_LINK: 3,
  UV_DIRENT_FIFO: 4,
  UV_DIRENT_SOCKET: 5,
  UV_DIRENT_CHAR: 6,
  UV_DIRENT_BLOCK: 7,

  // stat(2) mode bits
  S_IFMT: 0o170000,
  S_IFREG: 0o100000,
  S_IFDIR: 0o040000,
  S_IFCHR: 0o020000,
  S_IFBLK: 0o060000,
  S_IFIFO: 0o010000,
  S_IFLNK: 0o120000,
  S_IFSOCK: 0o140000,

  S_IRWXU: 0o700,
  S_IRUSR: 0o400,
  S_IWUSR: 0o200,
  S_IXUSR: 0o100,
  S_IRWXG: 0o070,
  S_IRGRP: 0o040,
  S_IWGRP: 0o020,
  S_IXGRP: 0o010,
  S_IRWXO: 0o007,
  S_IROTH: 0o004,
  S_IWOTH: 0o002,
  S_IXOTH: 0o001,

  // Node's extended set
  EXTENSIONLESS_FORMAT_JAVASCRIPT: 0,
  EXTENSIONLESS_FORMAT_WASM: 1,
} as const;

/** Type of `fs.constants`. */
export type FsConstants = typeof fsConstants;
