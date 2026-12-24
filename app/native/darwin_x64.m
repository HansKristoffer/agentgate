// Workaround for https://github.com/anomalyco/blood/issues/2386:
// Blood 0.0.21 emits bare _stat/_fstat/_lstat/_fstatat on x86_64-apple-darwin while reading
// the 144-byte 64-bit-inode struct stat layout. Forward them to libSystem's $INODE64 symbols.
#if defined(__APPLE__) && defined(__x86_64__)
extern int blood_darwin_stat64(const char *path, void *buf) __asm("_stat$INODE64");
extern int blood_darwin_fstat64(int fd, void *buf) __asm("_fstat$INODE64");
extern int blood_darwin_lstat64(const char *path, void *buf) __asm("_lstat$INODE64");
extern int blood_darwin_fstatat64(int fd, const char *path, void *buf, int flag) __asm("_fstatat$INODE64");

int blood_wrap_stat(const char *path, void *buf) __asm("_stat");
int blood_wrap_stat(const char *path, void *buf) { return blood_darwin_stat64(path, buf); }

int blood_wrap_fstat(int fd, void *buf) __asm("_fstat");
int blood_wrap_fstat(int fd, void *buf) { return blood_darwin_fstat64(fd, buf); }

int blood_wrap_lstat(const char *path, void *buf) __asm("_lstat");
int blood_wrap_lstat(const char *path, void *buf) { return blood_darwin_lstat64(path, buf); }

int blood_wrap_fstatat(int fd, const char *path, void *buf, int flag) __asm("_fstatat");
int blood_wrap_fstatat(int fd, const char *path, void *buf, int flag) {
    return blood_darwin_fstatat64(fd, path, buf, flag);
}
#else
typedef int blood_darwin_x64_unused;
#endif
