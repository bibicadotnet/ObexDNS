/**
 * @file defaults.ts
 * @description Embedded configuration template and persistent file initializers for Serverfull mode.
 * Allows dns-worker to initialize, export, and inspect its complete configuration without external files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Built-in canonical .env configuration template with comprehensive explanations.
 */
export const DEFAULT_ENV_SERVERFULL_TEMPLATE = `# ==============================================================================
# DNS Worker - Serverfull Mode Environment Configuration (.env.serverfull)
# Cấu hình môi trường chế độ Serverfull / Docker cho DNS Worker
# ==============================================================================
# You can edit this file directly, or copy it to .env (cp .env.serverfull .env).
# Bạn có thể sửa trực tiếp file này, hoặc sao chép thành .env (cp .env.serverfull .env).
# The server will automatically load .env, .env.serverfull, or system persistent .env.
# Máy chủ sẽ tự động nạp cấu hình từ .env, .env.serverfull hoặc .env của hệ thống.
# ==============================================================================

# ------------------------------------------------------------------------------
# 1. Server Network & Port Configuration / Cấu hình mạng và cổng dịch vụ
# ------------------------------------------------------------------------------
# Listening network interface (0.0.0.0 listens on all available interfaces).
# Địa chỉ IP card mạng lắng nghe (0.0.0.0 để lắng nghe trên tất cả các cổng mạng).
SERVERFULL_HOST=0.0.0.0

# Standard UDP DNS listening port (RFC 1035, default: 53).
# Cổng lắng nghe DNS UDP truyền thống (RFC 1035, mặc định: 53).
SERVERFULL_UDP_PORT=53

# DNS-over-TLS (DoT) listening port (RFC 7858, default: 853).
# Cổng lắng nghe DNS mã hoá qua TLS / DoT (RFC 7858, mặc định: 853).
SERVERFULL_DOT_PORT=853

# Plain HTTP Web Dashboard and unencrypted DoH listening port (default: 80).
# Cổng HTTP cho giao diện Web quản trị và DoH không mã hoá (mặc định: 80 trong Docker/Production).
SERVERFULL_HTTP_PORT=80

# Secure HTTPS Web Dashboard and encrypted DoH listening port (default: 443).
# Cổng HTTPS cho giao diện Web bảo mật và DoH mã hoá (mặc định: 443 trong Docker/Production, cần có chứng chỉ TLS).
SERVERFULL_HTTPS_PORT=443

# Disable the standard UDP DNS listener (true/false, default: false).
# Tắt dịch vụ DNS UDP truyền thống (true/false, mặc định: false).
# SERVERFULL_DISABLE_UDP=false

# Disable the DNS-over-TLS (DoT) listener (true/false, default: false).
# Tắt dịch vụ DNS mã hoá qua TLS / DoT (true/false, mặc định: false).
# SERVERFULL_DISABLE_DOT=false

# Disable the HTTPS Web & DoH listener (true/false, default: false).
# Tắt dịch vụ HTTPS (true/false, mặc định: false).
# SERVERFULL_DISABLE_HTTPS=false

# Comma-separated list of trusted reverse proxy IP addresses or CIDR blocks (e.g. 127.0.0.1, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16).
# When running behind a reverse proxy (Nginx, Caddy, Cloudflare, Bunny CDN, Traefik), enables reading real client IP from CF-Connecting-IP, bunny-client-ip, X-Forwarded-For, or X-Real-IP.
# Private/loopback addresses, Cloudflare edge IPs, and Bunny CDN (bunnet.net) edge IPs (synced automatically) are always trusted; no need to list them here.
# Only add public proxies that are NOT Cloudflare or Bunny CDN.
# Danh sách địa chỉ IP hoặc dải mạng CIDR của reverse proxy tin cậy (ngăn cách bằng dấu phẩy).
# Khi đặt sau proxy (Nginx, Caddy, Cloudflare, Bunny CDN, Traefik), cho phép lấy đúng IP thật của client qua các header chuyển tiếp.
# IP nội bộ/loopback, IP edge của Cloudflare và Bunny CDN (bunnet.net) (tự đồng bộ hàng ngày) luôn được tin cậy, không cần khai ở đây.
# Chỉ thêm các proxy public ngoài 2 dịch vụ trên.
# TRUSTED_PROXIES=127.0.0.1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16

# Max request body size in bytes for non-DoH endpoints (default: 8388608 = 8MB). DoH POST is always capped at 65535.
# Giới hạn kích thước body (byte) cho API thường (mặc định 8MB). DoH POST luôn bị chặn ở 65535.
# MAX_BODY_SIZE_BYTES=8388608

# ------------------------------------------------------------------------------
# 2. DNS-over-TLS (DoT) Domain & TLS Certificates / Tên miền DoT và chứng chỉ TLS
# ------------------------------------------------------------------------------
# Primary domain for DoT and automated SSL (e.g. dns.example.com).
# Tên miền chính cho DoT và tự động cấp SSL (kết hợp cùng CLOUDFLARE_API_TOKEN để tự cấp chứng chỉ).
# SERVERFULL_DOT_DOMAIN=dns.example.com

# Custom Server Location displayed in Setup Guide, Query Logs, and Log Details (useful for Anycast IPs or hiding real location, format: Name, CountryCode)
# Tuỳ chỉnh vị trí hiển thị của Server tại Setup Guide, Query Logs và Log Details (hữu ích cho IP Anycast hoặc muốn ẩn vị trí thật, định dạng: Tên, Mã quốc gia)
# SERVERFULL_LOCATION=Private, SG

# Additional domains for SSL (comma-separated), added to SERVERFULL_DOT_DOMAIN: the certificate covers both. Automatically issues base and wildcard (*.domain).
# Muốn thêm domain khác thì điền vào đây, phân tách bằng dấu phẩy; chứng chỉ phủ cả các domain này lẫn SERVERFULL_DOT_DOMAIN. Hệ thống tự cấp cả domain chính và wildcard.
# CERTBOT_DOMAINS=user.example.com,doh.example.com

# Cloudflare API Token for automated SSL (requires Zone -> DNS -> Edit).
# Token API Cloudflare để tự cấp và gia hạn SSL (yêu cầu quyền Zone -> DNS -> Edit).
# CLOUDFLARE_API_TOKEN=

# Cron schedule expression for automated SSL certificate renewal checks (default: "23 3 * * *", runs at 03:23 UTC daily).
# Lịch cron kiểm tra và tự động gia hạn chứng chỉ SSL (mặc định: "23 3 * * *", chạy lúc 03:23 UTC hàng ngày).
# SSL_RENEW_CRON=23 3 * * *

# Absolute path to your TLS private key file in PEM format (Docker volume default: /data/ssl/privkey.pem).
# Đường dẫn tuyệt đối đến file khoá riêng (private key) TLS định dạng PEM (mount Docker mặc định: /data/ssl/privkey.pem).
# SERVERFULL_TLS_KEY_PATH=/data/ssl/privkey.pem

# Absolute path to your TLS fullchain certificate file in PEM format (Docker volume default: /data/ssl/fullchain.pem).
# Đường dẫn tuyệt đối đến file chứng chỉ (fullchain cert) TLS định dạng PEM (mount Docker mặc định: /data/ssl/fullchain.pem).
# SERVERFULL_TLS_CERT_PATH=/data/ssl/fullchain.pem

# ------------------------------------------------------------------------------
# 3. Encrypted Client Hello (ECH) / Cấu hình mã hoá ECH
# ------------------------------------------------------------------------------
# Enable Encrypted Client Hello (ECH) for HTTPS and TLS (default: true).
# Bật tính năng mã hoá ECH để che giấu tên miền truy cập khỏi nhà mạng (mặc định: true).
# SERVERFULL_ECH_ENABLED=true

# Custom Base64-encoded ECHConfigList (optional, generated automatically if left empty).
# Chuỗi ECHConfigList mã hoá Base64 tuỳ chỉnh (tuỳ chọn, để trống sẽ tự sinh theo tên miền).
# SERVERFULL_ECH_CONFIG=

# Fronting domain (outer SNI public_name) used for ECH camouflage (default: cloudflare-ech.com).
# Tên miền mặt trước (outer SNI) dùng để ngụy trang gói tin ECH (mặc định: cloudflare-ech.com).
# SERVERFULL_ECH_FRONTING_DOMAIN=cloudflare-ech.com

# ------------------------------------------------------------------------------
# 4. Database Configuration / Cấu hình cơ sở dữ liệu
# ------------------------------------------------------------------------------
# Database backend service type: File (local SQLite) or Turso (remote libSQL) (default: File).
# Loại cơ sở dữ liệu sử dụng: File (SQLite cục bộ) hoặc Turso (libSQL từ xa) (mặc định: File).
# DATABASE_SERVICE=File

# File path to local SQLite database (default: /data/dns_worker.sqlite on Docker, /var/lib/dns-worker/dns_worker.sqlite on Linux systemd).
# Đường dẫn lưu file SQLite cục bộ (Docker mặc định: /data/dns_worker.sqlite, Linux systemd: /var/lib/dns-worker/dns_worker.sqlite).
# SERVERFULL_DB_PATH=

# Optional remote URL or S3 file name to initialize SQLite database on first container startup (Docker only).
# - Automatic S3 / Cloudflare R2 Restore: If BACKUP_S3_BUCKET is configured below, ObexDNS will automatically
#   pull and restore 'latest.tar.zst' from your private S3 bucket on first boot without needing DB_INIT_URL.
# - Specific S3 file: Set DB_INIT_URL=obexdns_backup_YYYYMMDD_HHMMSS.tar.zst to restore a specific archive from S3.
# - Public HTTP(S) URL: Supports raw .sqlite database, .tar.zst / .tar.gz archive, or .zip archive.
# Note: Executed ONCE only when /data/dns_worker.sqlite does not exist or is empty; never re-downloaded on restart/reboot.
# URL từ xa hoặc tên file S3 để tự động nạp dữ liệu khi khởi động container lần đầu (chỉ Docker).
# - Tự động từ S3 / Cloudflare R2: Nếu đã khai báo BACKUP_S3_BUCKET bên dưới, container sẽ TỰ ĐỘNG kéo bản
#   'latest.tar.zst' từ bucket riêng tư (Private) về khôi phục mà KHÔNG CẦN khai báo DB_INIT_URL hay mở Public URL.
# - Khôi phục bản S3 chỉ định: Đặt DB_INIT_URL=obexdns_backup_YYYYMMDD_HHMMSS.tar.zst để chọn bản cụ thể trong S3.
# - URL HTTP(S) công khai: Hỗ trợ file database .sqlite thô, file nén .tar.zst, .tar.gz hoặc file .zip.
# Lưu ý: Chỉ chạy 1 lần duy nhất khi database chưa có dữ liệu; không bao giờ tải lại khi restart/reboot.
# DB_INIT_URL=

# ------------------------------------------------------------------------------
# 5. Automated S3 / Cloudflare R2 Backup & Disaster Recovery / Sao lưu S3/R2 và Khôi phục
# ------------------------------------------------------------------------------
# When BACKUP_S3_BUCKET is set, ObexDNS automatically schedules daily backups to your S3-compatible storage.
# - Safety: Takes a consistent SQLite snapshot (VACUUM INTO) of the live WAL database, then compresses it with zstd at the lowest CPU priority.
# - Data backed up: everything in /data except local backups and temp/lock files: dns_worker.sqlite snapshot, .jwt_secret, ssl/ (certificate + private key), acme/ and config/ (your config/.env). The archive contains private keys and the secrets written in config/.env (Cloudflare token, S3 keys): keep the bucket private. Restore only runs when dns_worker.sqlite is missing or empty; files already present in /data are never overwritten. At every start, settings that are new in the image are inserted into config/.env (your values are never changed; see env-sync.mjs).
# - Dual upload: Uploads timestamped archive (obexdns_backup_YYYYMMDD_HHMMSS.tar.zst) AND updates 'latest.tar.zst'.
# - Fully Private: Connects via AWS SigV4 signed requests; your Cloudflare R2 / S3 bucket remains 100% private.
# Khi khai báo BACKUP_S3_BUCKET, ObexDNS sẽ tự động chạy cron sao lưu dữ liệu lên bộ lưu trữ tương thích S3.
# - An toàn tuyệt đối: Chụp snapshot nhất quán (VACUUM INTO) từ database WAL đang chạy rồi nén bằng zstd ở mức ưu tiên CPU thấp nhất.
# - Dữ liệu sao lưu: Toàn bộ /data trừ thư mục backups cục bộ và file tạm/khóa: gồm snapshot dns_worker.sqlite, .jwt_secret, ssl/ (chứng chỉ + khóa riêng), acme/ và config/ (file config/.env của bạn). Bản sao lưu chứa khóa riêng và các bí mật ghi trong config/.env (token Cloudflare, khóa S3) nên bucket phải để Private. Khôi phục chỉ chạy khi dns_worker.sqlite không có hoặc rỗng; file đã có trong /data không bị ghi đè. Mỗi lần khởi động, biến mới của image được chèn vào config/.env (giá trị bạn đã sửa không bao giờ bị đổi; xem env-sync.mjs).
# - Upload kép: Tự động lưu bản theo ngày giờ (obexdns_backup_YYYYMMDD_HHMMSS.tar.zst) và ghi đè bản cố định 'latest.tar.zst'.
# - Riêng tư 100%: Dùng chữ ký AWS SigV4 trực tiếp; bucket S3 / Cloudflare R2 của bạn hoàn toàn riêng tư (không cần bật Public).

# Cron schedule for automated persistent data backup (default: "0 2 * * *", runs at 02:00 UTC daily).
# Lịch cron chạy tự động sao lưu dữ liệu (mặc định: "0 2 * * *", chạy lúc 02:00 UTC hàng ngày).
# BACKUP_CRON=0 2 * * *

# Number of days to retain backups in S3 / Cloudflare R2 bucket (default: 30 days).
# Backups older than this threshold are automatically pruned from the bucket (latest.tar.zst is always kept).
# Số ngày lưu trữ các bản sao lưu trong bucket S3 / Cloudflare R2 (mặc định: 30 ngày).
# Các bản sao lưu cũ hơn ngưỡng này sẽ được tự động xóa khỏi bucket (luôn giữ lại bản latest.tar.zst).
# BACKUP_KEEP_DAYS=30

# Backup protection: when the container starts without restoring its database from the bucket (S3 error, bad
# archive, new database) and the bucket already holds backups, new backups are uploaded under their own name but do
# not replace 'latest' and nothing is pruned. Only if you want to keep the current database: set this to the ID shown
# in the backup / startup log and restart. An ID works once; an old one never lifts a later protection.
# Bảo vệ bản sao lưu: khi container khởi động mà không khôi phục được database từ bucket (S3 lỗi, file hỏng, database
# mới tạo) và bucket đã có sẵn bản sao lưu, các bản mới vẫn được tải lên theo tên riêng nhưng không ghi đè 'latest'
# và không dọn bản cũ. Chỉ khi muốn giữ database hiện tại: điền mã (ID) hiện trong log sao lưu / log khởi động rồi
# khởi động lại. Mỗi mã chỉ dùng cho một lần; mã cũ không mở khoá cho lần bảo vệ sau.
# BACKUP_ACCEPT_CURRENT_DB=

# S3 compatible API endpoint (for Cloudflare R2: https://<account_id>.r2.cloudflarestorage.com).
# Địa chỉ endpoint API tương thích S3 (với Cloudflare R2: https://<account_id>.r2.cloudflarestorage.com).
# BACKUP_S3_ENDPOINT=

# Target S3 / R2 bucket name where backup archives are stored.
# Tên bucket S3 / R2 dùng để lưu các bản sao lưu.
# BACKUP_S3_BUCKET=

# S3 region (default: "auto" for Cloudflare R2, or "us-east-1" for AWS S3).
# Khu vực S3 (mặc định: "auto" cho Cloudflare R2, hoặc "us-east-1" cho AWS S3).
# BACKUP_S3_REGION=auto

# S3 Access Key ID (API token with Object Read & Write permission).
# Access Key ID của tài khoản S3 / R2 (yêu cầu quyền đọc và ghi Object).
# BACKUP_S3_ACCESS_KEY_ID=

# S3 Secret Access Key.
# Secret Access Key của tài khoản S3 / R2.
# BACKUP_S3_SECRET_ACCESS_KEY=

# Optional directory prefix / subfolder in the bucket (default: "obexdns").
# Thư mục con trong bucket để chứa các bản sao lưu (mặc định: "obexdns").
# BACKUP_S3_PREFIX=obexdns

# Chunk size in KiB when compressing the backup archive (default: 512 = 512 KiB).
# Data is processed in small slices instead of all at once to avoid locking the CPU. The database snapshot itself is always taken by SQLite (VACUUM INTO) so it is guaranteed consistent; it is never copied file-by-file and is not paced.
# Dung lượng mỗi lát cắt (KiB) khi nén file backup (mặc định: 512 = 512 KiB).
# Dữ liệu được chia nhỏ thành từng phần thay vì xử lý ồ ạt một lần để không chiếm dụng hết CPU. Bản snapshot database luôn do chính SQLite tạo (VACUUM INTO) để đảm bảo nhất quán; không bao giờ copy file thô và không bị chia nhỏ.
# BACKUP_YIELD_CHUNK_KB=512

# Pause duration in milliseconds after each chunk during compression (default: 10).
# Pausing briefly yields CPU time to keep the server responsive and prevent long CPU spikes that could disrupt DNS resolution. Set to 0 to disable pausing.
# Thời gian nghỉ (mili giây) sau mỗi lát cắt khi nén file backup (mặc định: 10; 0 = không nghỉ).
# Khoảng nghỉ ngắn này nhường lại chu kỳ CPU cho luồng DNS, giúp giảm tải đột biến và giữ cho việc phân giải DNS không bị gián đoạn.
# BACKUP_YIELD_SLEEP_MS=10

# Compression level for zstd when creating .tar.zst backup archives (default: 1, range: 1-9).
# Level 1 is fastest and uses the lowest CPU. Because the SQLite database contains binary filter lists that cannot be compressed much further, higher levels (3-9) consume significantly more CPU while saving very little disk space. Keep at 1 on 1-CPU VPS.
# Mức độ nén zstd khi tạo file backup .tar.zst (mặc định: 1, dải từ 1 đến 9).
# Mức 1 nén nhanh nhất và tốn ít CPU nhất. Do database chứa danh sách chặn dạng nhị phân khó nén, việc tăng lên mức cao hơn (3-9) chỉ làm tốn thêm CPU mà dung lượng file giảm không đáng kể. Trên VPS 1 CPU nên giữ nguyên mức 1.
# BACKUP_ZSTD_LEVEL=1

# Also keep a local copy of backup archives on the server disk (default: false).
# Đồng thời lưu một bản sao lưu cục bộ trên ổ cứng máy chủ (mặc định: false).
# BACKUP_KEEP_LOCAL=false

# Directory path for local backup archives when BACKUP_KEEP_LOCAL is enabled (default: /data/backups).
# Đường dẫn thư mục lưu các bản backup cục bộ khi bật BACKUP_KEEP_LOCAL (mặc định: /data/backups).
# BACKUP_LOCAL_DEST=/data/backups

# SQLite in-memory page cache size in KiB (default: 32000 = 32 MiB; lower values reduce RAM usage).
# Kích thước bộ nhớ đệm trang SQLite tính bằng KiB (mặc định: 32000 = 32 MiB; giảm xuống nếu RAM hạn chế).
# SQLITE_CACHE_SIZE_KB=32000

# SQLite memory-mapped I/O (mmap) size in bytes (default: 67108864 = 64 MiB; lower values reduce process RSS).
# Dung lượng mmap cho đọc/ghi SQLite tính bằng byte (mặc định: 67108864 = 64 MiB; giảm xuống để hạ RSS RAM).
# SQLITE_MMAP_SIZE_BYTES=67108864

# SQLite -wal file is truncated back to this size after a checkpoint, in bytes (default: 67108864 = 64 MiB; minimum 1048576).
# File -wal của SQLite được cắt về kích thước này sau mỗi lần checkpoint, tính bằng byte (mặc định: 67108864 = 64 MiB; tối thiểu 1048576).
# SQLITE_WAL_SIZE_LIMIT_BYTES=67108864

# Run WAL checkpoints in a worker thread so COMMIT never copies the WAL into the database on the DNS thread (default: true; false = SQLite auto-checkpoint on the main thread).
# Chạy checkpoint WAL trong worker thread để COMMIT không phải copy WAL vào file DB trên luồng DNS (mặc định: true; false = SQLite tự checkpoint trên luồng chính).
# WAL_CHECKPOINT_WORKER=true

# How often the checkpoint worker runs a checkpoint, in milliseconds (default: 15000 = same rhythm as the log flush, minimum 1000). Idle databases cost nothing.
# Chu kỳ worker chạy checkpoint, tính bằng mili giây (mặc định: 15000, bằng nhịp ghi log; tối thiểu 1000). Database không có ghi mới thì không tốn gì.
# WAL_CHECKPOINT_INTERVAL_MS=15000

# Read-only worker processes (killable) for Query Logs and Analytics, so heavy reports never block DNS (default: 2; 0 = run reports on the main thread like before).
# Số tiến trình worker chỉ-đọc (kill được) cho Query Logs và Analytics, để báo cáo nặng không chặn DNS (mặc định: 2; 0 = chạy trên luồng chính như trước).
# SQLITE_READ_WORKERS=2

# Read worker processes are started on the first report and stopped after this many milliseconds without work, so an unused pool holds no RAM (default: 60000; 0 = start all workers at boot and keep them, like before).
# Worker đọc được khởi động khi có báo cáo đầu tiên và tự tắt sau chừng này mili giây không có việc, nên pool không dùng thì không tốn RAM (mặc định: 60000; 0 = khởi động hết lúc boot và giữ mãi như trước).
# SQLITE_READ_IDLE_MS=60000

# A report running longer than this is cancelled (its worker is replaced), in milliseconds (default: 20000, minimum 1000).
# Báo cáo chạy lâu hơn mức này sẽ bị hủy (worker được thay mới), tính bằng mili giây (mặc định: 20000, tối thiểu 1000).
# SQLITE_READ_TIMEOUT_MS=20000

# Pages released per incremental_vacuum step after log cleanup (default: 256 = about 1 MiB; smaller = shorter pauses of the DNS thread, more steps).
# Số trang trả lại cho hệ điều hành mỗi bước incremental_vacuum sau khi dọn log (mặc định: 256 = khoảng 1 MiB; nhỏ hơn = luồng DNS dừng ngắn hơn nhưng nhiều bước hơn).
# SQLITE_RECLAIM_CHUNK_PAGES=256

# Minimum number of free pages before the periodic cleanup reclaims disk space (default: 2048 = about 8 MiB).
# Số trang trống tối thiểu để lần dọn định kỳ mới thu hồi dung lượng đĩa (mặc định: 2048 = khoảng 8 MiB).
# SQLITE_RECLAIM_MIN_FREE_PAGES=2048

# Disk space reclamation stops once this many free pages remain (default: 256).
# Việc thu hồi dung lượng dừng khi số trang trống còn lại không vượt quá giá trị này (mặc định: 256).
# SQLITE_RECLAIM_STOP_BELOW_PAGES=256

# Time budget of one periodic disk space reclamation run, in milliseconds (default: 30000, minimum 1000). Leftover pages are taken by the next run.
# Thời gian tối đa cho một lần thu hồi dung lượng định kỳ, tính bằng mili giây (mặc định: 30000, tối thiểu 1000). Phần còn lại để lần sau xử lý tiếp.
# SQLITE_RECLAIM_MAX_MS=30000

# Remote Turso database connection URL (e.g. libsql://your-db.turso.io, used when DATABASE_SERVICE=Turso).
# URL kết nối database Turso từ xa (ví dụ: libsql://your-db.turso.io, dùng khi DATABASE_SERVICE=Turso).
# TURSO_DATABASE_URL=libsql://your-db-org.turso.io

# Authentication JWT token for remote Turso database (used when DATABASE_SERVICE=Turso).
# Token xác thực JWT cho database Turso từ xa (dùng khi DATABASE_SERVICE=Turso).
# TURSO_AUTH_TOKEN=your_turso_jwt_auth_token_here

# ------------------------------------------------------------------------------
# 5. Default Profile Routing / Định tuyến Profile mặc định
# ------------------------------------------------------------------------------
# Left empty or not found -> uses fallback upstream DNS (FAIL_OPEN_UPSTREAM), no filtering rules applied, no query logs recorded.
# Set an Access Key -> routes queries using that Access Point's profile configuration.
# Để trống hoặc không tìm thấy -> dùng DNS dự phòng (FAIL_OPEN_UPSTREAM), không áp luật, không ghi log.
# Điền Access Key -> chạy theo cấu hình profile của Access Point đó.
# SERVERFULL_DEFAULT_PROFILE_KEY=your_access_key_here

# ------------------------------------------------------------------------------
# 6. Security, JWT & Session Secrets / Bảo mật, JWT và phiên đăng nhập
# ------------------------------------------------------------------------------
# Secret key for JWT session tokens (min 32 chars; auto-generated and saved if left empty).
# Khoá bí mật ký token JWT phiên đăng nhập (tối thiểu 32 ký tự; để trống sẽ tự sinh ngẫu nhiên).
# JWT_SECRET=replace_with_a_secure_random_jwt_secret_string_32chars_min

# Key Encryption Key (KEK) for envelope encryption of sensitive fields like 2FA/TOTP secrets.
# Khoá mã hoá cấp 2 (KEK) dùng để mã hoá phong bì các dữ liệu nhạy cảm như khoá 2FA/TOTP.
# KEK_v1=replace_with_a_secure_random_kek_secret

# Session duration for standard logins in minutes (default: 1440 = 24 hours).
# Thời hạn của phiên đăng nhập thông thường tính bằng phút (mặc định: 1440 = 24 giờ).
# DEFAULT_SESSION_EXPIRATION_MINUTES=1440

# Session duration when 'Remember Me' is selected, in days (default: 7).
# Thời hạn phiên đăng nhập khi tích chọn 'Ghi nhớ đăng nhập', tính bằng ngày (mặc định: 7).
# OPTIONAL_SESSION_EXPIRATION_DAYS=7

# Short-lived access token expiration time in minutes (default: 10).
# Thời hạn của token truy cập ngắn hạn tính bằng phút (mặc định: 10).
# ACCESS_TOKEN_EXPIRATION_MINUTES=10

# Maximum allowed distance in km between login location and current request (default: 50).
# Khoảng cách địa lý tối đa cho phép (km) giữa IP đăng nhập và IP truy cập hiện tại (mặc định: 50).
# SESSION_GEO_DISTANCE_KM=50

# TTL for temporary 2FA/TOTP verification session during login in seconds (default: 300 = 5 minutes).
# Thời gian chờ xác thực mã 2FA/TOTP khi đăng nhập tính bằng giây (mặc định: 300 = 5 phút).
# PREAUTH_TTL_SECONDS=300

# Minimum interval in seconds between database writes for updating session last-active status (default: 60).
# Giãn cách tối thiểu giữa các lần ghi thời gian hoạt động của phiên vào DB (giây, mặc định: 60).
# SESSION_LAST_ACTIVE_UPDATE_INTERVAL=60

# In-memory authentication cache TTL for dashboard requests in seconds (default: 30).
# Thời gian lưu cache RAM cho việc xác thực người dùng trong các request web (giây, mặc định: 30).
# AUTH_CACHE_TTL_SEC=30

# ------------------------------------------------------------------------------
# 7. DNS Upstream & Fallback Settings / Máy chủ DNS thượng nguồn và dự phòng
# ------------------------------------------------------------------------------
# Fallback upstream DNS used when no rules match or during emergency fail-open (DoH/DoT/TCP/DNS Stamps).
# Máy chủ DNS dự phòng khi không khớp quy tắc nào hoặc khi hệ thống gặp sự cố (hỗ trợ DoH, DoT, TCP).
# FAIL_OPEN_UPSTREAM=https://freedns.controld.com/no-ads-malware-typo

# Auxiliary domain used to bootstrap and resolve IP addresses for DoH hostnames (default: www.okx.com).
# Tên miền phụ trợ dùng để phân giải địa chỉ IP khởi tạo cho các máy chủ DoH (mặc định: www.okx.com).
# SUBSTITUTE_DOMAIN=www.okx.com

# Upstream DoH HTTP/2 hedging delay in milliseconds (RFC 8484, default: 100, min: 20).
# A query without an answer after this time is sent a second time on ANOTHER connection (one is opened if there is none; slow queries share it). The first answer wins and the other copy is cancelled.
# Connections are managed on their own from numbers the pool reads or measures: the limit each upstream announces in its HTTP/2 SETTINGS (MAX_CONCURRENT_STREAMS) is used up to 100%, the next connection opens when the queries running reach DOH_H2_OPEN_PCT of the announced limits, and surplus connections are closed once the others can carry the load (queries already running on them finish first).
# Độ trễ kích hoạt truy vấn DoH HTTP/2 dự phòng (hedging) tính bằng mili giây (RFC 8484, mặc định: 100, tối thiểu: 20).
# Truy vấn quá thời gian này chưa có kết quả sẽ được gửi thêm một bản sang kết nối KHÁC (chưa có thì mở một kết nối mới, các truy vấn chậm dùng chung). Bên nào trả lời trước thì lấy, bản còn lại bị hủy.
# Kết nối tự quản lý theo số liệu đọc hoặc đo được: giới hạn mỗi upstream công bố trong HTTP/2 SETTINGS (MAX_CONCURRENT_STREAMS) được dùng đủ 100%, kết nối kế tiếp mở khi số truy vấn đang chạy đạt DOH_H2_OPEN_PCT giới hạn đã công bố, và kết nối dư bị đóng khi các kết nối còn lại gánh nổi (truy vấn đang chạy trên đó được chạy nốt).
# DOH_H2_HEDGE_MS=100

# Share of the announced HTTP/2 limit (SETTINGS_MAX_CONCURRENT_STREAMS) at which the next upstream connection is opened, in percent (default: 90, range: 10-100).
# Queries running on the open connections reach this share -> the next connection starts its handshake, so it is ready before the current ones are full. Lower = opens earlier (more connections, fewer queries waiting for a handshake). 100 = open only when every connection is full. An upstream that announces no limit is treated as 100 streams per connection.
# Phần trăm giới hạn HTTP/2 mà upstream công bố (SETTINGS_MAX_CONCURRENT_STREAMS) khi kết nối kế tiếp được mở (mặc định: 90, khoảng 10-100).
# Số truy vấn đang chạy đạt mức này thì kết nối kế tiếp bắt đầu bắt tay, để nó sẵn sàng trước khi các kết nối hiện tại đầy. Thấp hơn = mở sớm hơn (nhiều kết nối hơn, ít truy vấn phải chờ bắt tay hơn). 100 = chỉ mở khi mọi kết nối đã đầy. Upstream không công bố giới hạn được coi là 100 stream mỗi kết nối.
# DOH_H2_OPEN_PCT=90

# Seconds between upstream DoH summary lines in the docker log (default: 60, range: 1-3600, 0 = off).
# Each line (one per upstream) gives query volume, failures by type, retries, hedges, queueing, connections and latency percentiles. It never contains a domain or client address.
# Số giây giữa các dòng tổng hợp DoH thượng nguồn trong docker log (mặc định: 60, khoảng 1-3600, 0 = tắt).
# Mỗi dòng (mỗi upstream một dòng) cho biết lưu lượng, lỗi theo loại, số lần thử lại, hedge, hàng đợi, kết nối và độ trễ p50/p95/p99. Không bao giờ chứa tên miền hay địa chỉ client.
# DOH_H2_STATS_SEC=60

# Throttle interval in seconds for updating profile last-active status in database (default: 3600 = 1 hour).
# Giãn cách tối thiểu giữa các lần cập nhật thời gian hoạt động của profile vào DB (giây, mặc định: 3600 = 1 giờ).
# THROTTLE_ACTIVE_SEC=3600

# How long a client IP is remembered as actively using this server's DNS in seconds (default: 60).
# Thời gian ghi nhớ một IP thiết bị đang dùng DNS của máy chủ này (giây, mặc định: 60, dùng cho Debug API).
# ACTIVE_DNS_CACHE_TTL=60

# ------------------------------------------------------------------------------
# 8. In-Memory Cache Limits (L1 RAM) / Giới hạn bộ nhớ đệm RAM L1
# ------------------------------------------------------------------------------
# Maximum RAM budget in bytes for caching 64-bit domain filter tables (default: 268435456 = 256 MiB).
# Ngân sách RAM tối đa cho cache bảng lọc tên miền 64-bit (byte, mặc định 256 MiB; VPS 1GB+ có thể nâng 256-512 MiB).
# FILTER_MEM_BYTES=268435456

# In-memory retention time for profile filter tables in milliseconds (default: 0 = never expire by time; managed by ByteCappedMap and sync invalidation).
# Thời gian lưu bảng lọc của profile trong RAM (mili giây, mặc định: 0 = lưu vĩnh viễn đến khi có sync mới hoặc bị đẩy bởi FILTER_MEM_BYTES).
# FILTER_MEM_TTL=0

# In-memory retention time for profile settings & rules in milliseconds (default: 0 = never expire by time; managed by CONFIG_CACHE_LIMIT and instant clearCache).
# Thời gian lưu cấu hình và quy tắc của profile trong RAM (mili giây, mặc định: 0 = lưu vĩnh viễn đến khi user chỉnh sửa hoặc bị đẩy bởi CONFIG_CACHE_LIMIT).
# CONFIG_MEM_TTL=0

# Maximum number of profiles whose settings & metadata are cached in RAM (default: 5000).
# Số lượng profile tối đa được lưu cấu hình trong RAM L1 (mặc định: 5000).
# CONFIG_CACHE_LIMIT=5000

# Maximum number of resolved DNS query answers cached in RAM (default: 50000).
# Expired TTL records are lazy-evicted on query and swept from RAM every CLEANUP_INTERVAL_SEC.
# Số bản ghi DNS query tối đa được cache trong RAM L1 (mặc định: 50000).
# Bản ghi hết hạn TTL sẽ tự xoá khi có truy vấn hoặc được dọn sạch định kỳ theo CLEANUP_INTERVAL_SEC.
# DNS_CACHE_LIMIT=50000

# Maximum number of "blocked domain already logged" marks kept in RAM (default: 50000).
# A blocked domain is written to the log once per profile; later blocked queries only bump rollup counters.
# Marks are dropped when the profile config changes or when log rows of that profile are deleted.
# Số dấu "tên miền bị chặn đã được ghi log" tối đa lưu trong RAM (mặc định: 50000).
# Mỗi tên miền bị chặn chỉ ghi log một lần cho mỗi profile; các lần chặn sau chỉ tăng bộ đếm rollup.
# Dấu bị xoá khi cấu hình profile đổi hoặc khi profile đó bị xoá bớt dòng log.
# BLOCK_LOG_MARK_LIMIT=50000

# Bật/tắt LOG_DEDUPE (mặc định: true). Khi bật, kết quả PASS giống hệt dòng đã ghi gần nhất của cùng thiết bị,
# tên miền và loại bản ghi thì không ghi thêm dòng log mà chỉ được đếm vào Analytics. "Giống" nghĩa là cùng action,
# reason, upstream, ECS và cùng tập IP (không tính thứ tự và latency). Có gì đổi là ghi dòng mới, FAIL luôn được ghi.
# Đặt false để ghi mỗi lần hỏi upstream một dòng như trước. Cần khởi động lại để đổi.
# Turn LOG_DEDUPE on/off (default: true). When on, a PASS result identical to the last logged row of the same device,
# domain and record type writes no new row and is only counted in Analytics. Identical means the same action, reason,
# upstream, ECS and the same set of IPs (order and latency do not count). Any change is logged, FAIL is always logged.
# Set false to log every upstream resolution as before. Restart to apply.
# LOG_DEDUPE=true

# Maximum number of LOG_DEDUPE marks kept in RAM (default: 50000). One mark per device + domain + record type.
# When full, the oldest marks are dropped: that domain is logged once more on its next resolution.
# Số dấu của LOG_DEDUPE tối đa lưu trong RAM (mặc định: 50000). Mỗi dấu ứng với một cặp thiết bị + tên miền + loại bản ghi.
# Khi đầy, dấu cũ nhất bị bỏ: tên miền đó sẽ được ghi thêm một dòng ở lần hỏi tiếp theo.
# LOG_DEDUPE_MARK_LIMIT=50000

# How long (seconds) a REDIRECT answer built only from the rule (fixed IP, TXT or CNAME) stays cached in RAM (default: 31536000 = 1 year, i.e. until cleared).
# Safe because any rule/setting change clears the profile's cache. Cache hits are counted, not logged. Records sent to clients keep their own 60s TTL.
# A CNAME redirect that resolves the target's addresses follows the target's real TTL instead.
# Thời gian (giây) một câu trả lời REDIRECT chỉ dựa trên rule (IP cố định, TXT hoặc CNAME) được giữ trong RAM (mặc định: 31536000 = 1 năm, tức là đến khi bị xoá).
# An toàn vì mọi thay đổi rule/setting đều xoá cache của profile. Cache trúng chỉ được đếm, không ghi log. Bản ghi gửi cho client vẫn có TTL 60 giây.
# REDIRECT dạng CNAME có phân giải IP của đích thì theo TTL thật của đích.
# STATIC_REDIRECT_CACHE_TTL=31536000

# Maximum number of Profile Key mappings cached in RAM (default: 10000).
# Số lượng khoá Profile Key tối đa được ánh xạ trong RAM L1 (mặc định: 10000).
# PROFILE_KEY_CACHE_LIMIT=10000

# Maximum number of entries in Node.js simulated Cache API (default: 20000).
# Used for auxiliary data: GeoIP client IP lookups, active client presence, 2FA preauth, cron throttles, and L2 profile fallback.
# Does NOT limit DNS query cache (DNS_CACHE_LIMIT), profile configs (CONFIG_CACHE_LIMIT), or blocklists (FILTER_MEM_BYTES).
# Số bản ghi tối đa trong bộ nhớ đệm Cache API giả lập của Node.js (mặc định: 20000).
# [Bao hàm]: Dữ liệu phụ trợ hệ thống như bảng tra cứu GeoIP (IP client), thiết bị đang online (active DNS profile), cờ cron/hệ thống, xác thực 2FA tạm thời và L2 profile cache.
# [Lưu ý]: KHÔNG ảnh hưởng hay giới hạn DNS cache (DNS_CACHE_LIMIT), cấu hình profile (CONFIG_CACHE_LIMIT) hay danh sách chặn (FILTER_MEM_BYTES).
# MEMORY_CACHE_LIMIT=20000

# Maximum number of parsed custom rule patterns cached in RAM (default: 5000).
# Số lượng quy tắc tùy chỉnh (custom rules) đã phân tích cú pháp tối đa được lưu trong RAM (mặc định: 5000).
# RULE_PARSE_CACHE_LIMIT=5000

# Cloudflare Zone ID for global edge cache invalidation when running behind Cloudflare CDN proxy (optional).
# Mã định danh Zone của Cloudflare để tự động xoá cache toàn cầu khi thay đổi cấu hình profile (tuỳ chọn).
# CF_ZONE_ID=

# Cloudflare API Bearer token with 'Zone -> Cache Purge' permission (optional).
# Token API Cloudflare có quyền 'Zone -> Cache Purge' để tự động xoá cache proxy (tuỳ chọn).
# CF_PURGE_TOKEN=

# Website favicons on the Query Logs page / Favicon website ở trang Nhật ký truy vấn.
# Icons come only from Google's favicon service (the one behind https://www.google.com/s2/favicons, called directly on gstatic.com). If Google has no favicon for the host (or does not answer in time),
# the parent domain is asked next (edge.microsoft.com -> microsoft.com): at most 2 requests per domain. No other service is used.
# Requests are queued and sent a few at a time with a short pause between them.
# Favicon chỉ lấy từ dịch vụ favicon của Google (cái nằm sau https://www.google.com/s2/favicons, gọi thẳng trên gstatic.com). Nếu Google không có favicon cho host (hoặc không trả lời kịp),
# domain cha được hỏi tiếp (edge.microsoft.com -> microsoft.com): tối đa 2 request cho mỗi domain. Không dùng dịch vụ nào khác.
# Các request được xếp hàng và gửi từng nhóm nhỏ, có nhịp nghỉ giữa các lượt.

# How long a favicon, or the answer "no favicon", is kept in RAM, in seconds (default: 86400 = 24 hours). Lost when the server restarts.
# Also sent to the browser as Cache-Control max-age. A lookup where Google did not answer (timeout, 429, 5xx) is never cached.
# Thời gian giữ favicon, hoặc kết quả "không có favicon", trong RAM, tính bằng giây (mặc định: 86400 = 24 giờ). Mất khi khởi động lại server.
# Đồng thời gửi cho trình duyệt qua Cache-Control max-age. Lượt tra mà Google không trả lời (timeout, 429, 5xx) không bao giờ được lưu.
# ICON_CACHE_TTL_SEC=86400

# Maximum number of favicon requests sent to Google at the same time (default: 4, minimum: 1).
# Số request favicon tối đa gửi tới Google cùng lúc (mặc định: 4, tối thiểu: 1).
# ICON_FETCH_CONCURRENCY=4

# Pause in milliseconds after each favicon request before its slot is reused (default: 10, minimum: 0).
# Thời gian nghỉ (mili giây) sau mỗi request favicon trước khi luồng đó được dùng lại (mặc định: 10, tối thiểu: 0).
# ICON_FETCH_DELAY_MS=10

# Timeout in milliseconds of one favicon request; on timeout the parent domain is tried. Queue waiting time is not counted (default: 100, minimum: 10).
# Thời gian chờ tối đa (mili giây) của một request favicon; quá hạn thì chuyển sang domain cha. Thời gian xếp hàng không được tính (mặc định: 100, tối thiểu: 10).
# ICON_FETCH_TIMEOUT_MS=100

# ------------------------------------------------------------------------------
# 9. Blocklist Parsing & Capacity Limits / Giới hạn dung lượng và quy tắc bộ lọc
# ------------------------------------------------------------------------------
# Maximum number of domains processed from a single blocklist during sync (default: 2000000).
# Số lượng tên miền tối đa xử lý từ một danh sách chặn trong một lần đồng bộ (mặc định: 2000000).
# MAX_LIST_DOMAINS=2000000

# Maximum file size allowed for a downloaded filter list in bytes (default: 104857600 = 100 MB).
# Dung lượng file tối đa cho phép khi tải về một danh sách bộ lọc (byte, mặc định: 100 MB = 104857600).
# MAX_LIST_BYTES=104857600

# Maximum number of regex & wildcard rules kept from a single blocklist URL (default: 1000).
# Số quy tắc regex & wildcard tối đa được giữ lại từ một danh sách bộ lọc (mặc định: 1000).
# MAX_REGEX_RULES=1000

# ------------------------------------------------------------------------------
# 10. Scheduled Tasks & List Sync (Cron) / Tác vụ định kỳ và đồng bộ danh sách (Cron)
# ------------------------------------------------------------------------------
# Automatic refresh interval for System Lists in seconds (default: 21600 = 6 hours).
# Chu kỳ tự động làm mới danh sách hệ thống dùng chung (giây, mặc định: 21600 = 6 giờ; hỗ trợ ETag 304).
# SYNC_SYSTEM_INTERVAL_SEC=21600

# Automatic refresh interval for user custom lists per profile in seconds (default: 86400 = 24 hours).
# Chu kỳ tự động làm mới các danh sách riêng của từng profile (giây, mặc định: 86400 = 24 giờ).
# SYNC_PROFILE_INTERVAL_SEC=86400

# Sleep time in seconds when no profile is due for sync before querying DB again (default: 1800 = 30 minutes).
# Thời gian chờ trước khi kiểm tra lại DB khi không có profile nào đến hạn đồng bộ (giây, mặc định: 1800 = 30 phút).
# SYNC_IDLE_INTERVAL_SEC=1800

# Number of profiles processed per cron tick, each syncing one list (default: 1).
# Số profile được xử lý trong mỗi lượt cron chạy, mỗi profile đồng bộ 1 danh sách (mặc định: 1).
# SYNC_BATCH_SIZE=1

# Minimum cooldown in seconds before forced re-downloading a recently synced system list (default: 60).
# Thời gian tối thiểu giữa các lần bắt buộc tải lại một system list khi bấm force sync (giây, mặc định: 60).
# SYNC_FORCE_COOLDOWN_SEC=60

# Network timeout in milliseconds when downloading external filter lists (default: 30000 = 30 seconds).
# Thời gian chờ tối đa khi tải danh sách bộ lọc từ internet (mili giây, mặc định: 30000 = 30 giây).
# SYNC_TIMEOUT_MS=30000

# Maximum retry attempts when a list download fails with a transient error (default: 2, 0 to disable).
# Số lần thử lại tối đa khi tải danh sách bị lỗi mạng tạm thời (mặc định: 2, đặt 0 để tắt).
# LIST_FETCH_MAX_RETRIES=2

# Base delay in milliseconds before the first download retry, doubles on each attempt (default: 1000).
# Độ trễ khởi đầu trước lần thử lại đầu tiên (mili giây, nhân đôi ở các lần sau, mặc định: 1000).
# LIST_FETCH_RETRY_DELAY_MS=1000

# Maximum HTTP redirects followed when downloading a filter list URL (default: 5).
# Số lần chuyển hướng HTTP (redirect) tối đa được chấp nhận khi tải danh sách (mặc định: 5).
# LIST_FETCH_MAX_REDIRECTS=5

# While parsing a large list, pause after every N domains to keep the server responsive (default: 5000).
# Số lượng tên miền phân tích trước khi nhường CPU một chút để server luôn mượt (mặc định: 5000).
# SYNC_YIELD_BATCH_SIZE=5000

# Pause duration in milliseconds during heavy list parsing (default: 10).
# Độ dài mỗi lần tạm nghỉ CPU khi phân tích danh sách lớn (mili giây, mặc định: 10).
# SYNC_YIELD_SLEEP_MS=10

# Entries processed per slice when deduplicating and indexing a large filter list (sync and load into RAM), then the server pauses so DNS queries keep flowing (default: 131072, minimum 4096).
# Số mục xử lý mỗi lát khi lọc trùng và dựng chỉ mục cho danh sách lớn (lúc sync và lúc nạp vào RAM), sau mỗi lát server nghỉ để các truy vấn DNS được phục vụ (mặc định: 131072, tối thiểu 4096).
# FILTER_YIELD_CHUNK_ITEMS=131072

# Pause in milliseconds between two slices of that work (default: 1, maximum 1000). A smaller chunk or a longer pause lowers the longest DNS stall but makes a list load slower.
# Thời gian nghỉ giữa hai lát (mili giây, mặc định: 1, tối đa 1000). Lát nhỏ hơn hoặc nghỉ lâu hơn thì độ đứng DNS dài nhất giảm, nhưng nạp list chậm hơn.
# FILTER_YIELD_SLEEP_MS=1

# How often the cleanup task runs to sweep expired DNS cache in RAM, delete expired logs, and purge inactive users in seconds (default: 600 = 10 minutes).
# Chu kỳ chạy tác vụ dọn dẹp hệ thống (quét DNS cache hết hạn trong RAM, xoá log và tài khoản hết hạn) tính bằng giây (mặc định: 600 = 10 phút, tối thiểu 60).
# CLEANUP_INTERVAL_SEC=600

# How often to refresh official Cloudflare & Bunny CDN edge server IP ranges in seconds (default: 86400 = 1 day).
# Chu kỳ cập nhật dải IP máy chủ biên chính thức của Cloudflare và Bunny CDN (bunnet.net) tính bằng giây (mặc định: 86400 = 1 ngày, tối thiểu 60).
# CF_IP_SYNC_INTERVAL_SEC=86400

# ------------------------------------------------------------------------------
# 11. Quotas, Retention & Inactivity Policy / Hạn mức, lưu trữ log và tài khoản rác
# ------------------------------------------------------------------------------
# Maximum number of profiles allowed per regular user (default: 10).
# Số lượng profile tối đa một người dùng thường có thể tạo (mặc định: 10).
# MAX_PROFILES_PER_USER=10

# Maximum number of access points allowed per profile (default: 100).
# Số lượng điểm truy cập (Access Point) tối đa cho mỗi profile (mặc định: 100).
# MAX_ACCESS_POINTS_PER_PROFILE=100

# Maximum number of custom filter lists allowed per profile (default: 5).
# Số danh sách bộ lọc tự thêm (custom list) tối đa trong một profile (mặc định: 5).
# MAX_CUSTOM_LISTS_PER_PROFILE=5

# Domain Upstreams (per-domain upstream rules) limits per profile. Defaults: 100 lines, 4096 characters per line, 200 domains, 5 different upstreams.
# A domain is one entry between [/ and /] ("[/a.com/b.com/]" is 2, "*.a.com" is 1). Distinct upstreams are SSRF-checked and probed on save.
# Giới hạn Domain Upstreams (upstream theo tên miền) cho mỗi profile. Mặc định: 100 dòng, 4096 ký tự mỗi dòng, 200 tên miền, 5 upstream khác nhau.
# Tên miền là mỗi mục nằm giữa [/ và /] ("[/a.com/b.com/]" tính 2, "*.a.com" tính 1). Mỗi upstream khác nhau được kiểm tra SSRF và probe khi lưu.
# DOMAIN_UPSTREAMS_MAX_LINES=100
# DOMAIN_UPSTREAMS_MAX_LINE_LENGTH=4096
# DOMAIN_UPSTREAMS_MAX_DOMAINS=200
# DOMAIN_UPSTREAMS_MAX_UPSTREAMS=5

# Global hard cap on log retention days for ALL profiles across the server (default: 30).
# Mức trần toàn hệ thống cho số ngày lưu trữ nhật ký truy vấn DNS của mọi profile (mặc định: 30 ngày).
# MAX_LOG_RETENTION_DAYS=30

# Hard cap on log retention days for admin accounts (default: 30).
# Mức trần số ngày lưu log cho tài khoản quản trị viên (mặc định: 30 ngày, không vượt quá MAX_LOG_RETENTION_DAYS).
# ADMIN_USER_MAX_LOG_RETENTION_DAYS=30

# Default log retention days applied to newly created admin profiles (default: 7).
# Số ngày lưu log mặc định khi tạo mới profile cho tài khoản admin (mặc định: 7 ngày).
# DEFAULT_LOG_RETENTION_DAYS=7

# Hard cap on log retention days for regular user accounts (default: 1).
# Mức trần số ngày lưu log cho tài khoản người dùng thông thường (mặc định: 1 ngày).
# NORMAL_USER_MAX_LOG_RETENTION_DAYS=1

# Default log retention days applied to newly created regular user profiles (default: 0, 0 = disable logging).
# Số ngày lưu log mặc định khi tạo mới profile cho người dùng thường (mặc định: 0, 0 = tắt ghi log).
# NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS=0

# Hard cap on stored raw log rows per profile on SQLite (default: 10000, 0 = no cap).
# Keeps ~7-10 MB of recent Query Logs per profile so disk stays bounded with 1,000+ active profiles; older rows trim automatically while daily/hourly Analytics remain intact.
# Giới hạn cứng số dòng log thô lưu cho mỗi profile trong SQLite (mặc định: 10000, 0 = không giới hạn).
# Giữ ~7-10 MB Query Logs gần nhất mỗi profile để không tràn ổ cứng khi có 1.000+ profile bật log; log cũ hơn tự cắt dần nhưng biểu đồ/thống kê Analytics vẫn giữ đủ theo số ngày lưu.
# MAX_LOGS_PER_PROFILE=10000

# SQLite disk space reclamation mode after log deletion (INCREMENTAL recovers space gradually, NONE disables it).
# Chế độ thu hồi dung lượng đĩa của SQLite sau khi xoá log (INCREMENTAL giải phóng dần, NONE để tắt).
# AUTO_VACUUM=INCREMENTAL

# Inactivity period in days with zero DNS queries before an unused profile and its logs are auto-cleared (default: 30, 0 to disable).
# Số ngày liên tiếp không có truy vấn DNS để tự động xoá profile và log không hoạt động (mặc định: 30, 0 = tắt).
# INACTIVITY_THRESHOLD_DAYS=30

# Inactivity period in days with zero logins before a zombie user account is deleted (default: 90, 0 to disable).
# Số ngày liên tiếp không đăng nhập để tự động xoá tài khoản người dùng bị bỏ hoang (mặc định: 90, 0 = tắt).
# INACTIVITY_USER_DAYS=90

# Number of log rows deleted per chunk across all log deletions (cron cleanup, row-cap trimming, manual purges, profile/user deletion; default: 2500).
# Keeping this between 2000-3000 prevents long synchronous SQLite locks, ensuring real-time DNS resolution is never blocked.
# Số dòng log được xoá trong mỗi mẻ nhỏ cho mọi thao tác xoá log (cron dọn dẹp định kỳ, cắt trần log, xoá log thủ công, xoá profile/tài khoản; mặc định: 2500).
# Giữ giá trị này trong khoảng 2000-3000 để tránh khoá đồng bộ SQLite quá lâu, đảm bảo phân giải DNS không bị đứng hay gián đoạn.
# LOG_CLEANUP_CHUNK_SIZE=2500

# Pause duration in milliseconds between cleanup chunks (and between chunks of a cache-hit counter backlog, and between the statements that fold hourly rollups into daily rollups) to yield the event loop and keep DNS responsive (default: 10).
# Độ dài mỗi lần tạm nghỉ (sleep nhường event loop) giữa các mẻ xoá log, giữa các mẻ ghi bộ đếm cache hit và giữa các lệnh gộp bảng theo giờ thành bảng theo ngày để phân giải DNS luôn mượt (mili giây, mặc định: 10).
# LOG_CLEANUP_YIELD_SLEEP_MS=10

# Daily analytics statistics: when a day (UTC) is over, the cleanup cron adds up its hourly statistics into one row per key per day, so 7-30 day Analytics ranges read far fewer rows. It runs like log cleanup: small steps (one profile, one day, one statistic type per statement) with a pause of LOG_CLEANUP_YIELD_SLEEP_MS after each, so DNS keeps being answered. Raw logs are not read or deleted by this step.
# Maximum profile-days folded per cleanup cycle (default: 0 = unlimited, folds everything that is waiting). Example: 3 profiles with 30 days waiting = 90 profile-days. The first run after upgrading has the most to do; afterwards it is about 1 per profile per day. With a limit, the rest is folded in later cycles and Analytics keeps reading those days from the hourly statistics.
# Thống kê theo ngày: khi một ngày (UTC) kết thúc, cron dọn dẹp cộng thống kê theo giờ của ngày đó thành một dòng cho mỗi khoá mỗi ngày, để Analytics khoảng 7-30 ngày đọc ít dòng hơn nhiều. Cách chạy giống xoá log: chia thành bước nhỏ (mỗi lệnh gồm một profile, một ngày, một loại thống kê), sau mỗi lệnh nghỉ LOG_CLEANUP_YIELD_SLEEP_MS để DNS vẫn được trả lời. Bước này không đọc và không xoá log thô.
# Số profile-ngày tối đa được gộp trong một lượt dọn dẹp (mặc định: 0 = không giới hạn, gộp hết phần đang chờ). Ví dụ: 3 profile, mỗi profile còn 30 ngày chưa gộp = 90 profile-ngày. Lượt đầu sau khi nâng cấp nhiều việc nhất; sau đó mỗi profile chỉ thêm khoảng 1 mỗi ngày. Nếu đặt giới hạn, phần còn lại được gộp ở các lượt sau, trong lúc đó Analytics vẫn đọc những ngày ấy từ thống kê theo giờ.
# DAILY_ROLLUP_BATCH_LIMIT=0

# Order of work: days folded for one profile before moving to the next one (default: 2, min: 1). It does not limit the total.
# Thứ tự làm việc: số ngày gộp cho một profile trước khi chuyển sang profile kế tiếp (mặc định: 2, tối thiểu: 1). Không giới hạn tổng khối lượng.
# DAILY_ROLLUP_DAYS_PER_PASS=2

# Hours to wait after a day ends before folding it, so late counter writes have landed (default: 3, min: 1).
# Số giờ chờ sau khi một ngày kết thúc mới gộp, để các lần ghi bộ đếm đến muộn kịp vào (mặc định: 3, tối thiểu: 1).
# DAILY_ROLLUP_LAG_HOURS=3

# Cache hits are served from RAM without a log row; they are counted in memory and written into the hourly analytics rollups every 15s.
# Maximum counter rows written per db.batch() (default: 200, min: 20). Larger backlogs are written in several chunks separated by LOG_CLEANUP_YIELD_SLEEP_MS.
# Cache hit không ghi log chi tiết mà được đếm trong RAM rồi ghi vào bảng thống kê theo giờ mỗi 15 giây.
# Số dòng bộ đếm tối đa ghi trong mỗi db.batch() (mặc định: 200, tối thiểu: 20). Phần dư được ghi thành nhiều mẻ, nghỉ giữa các mẻ theo LOG_CLEANUP_YIELD_SLEEP_MS.
# CACHE_HIT_FLUSH_CHUNK_SIZE=200

# Maximum log rows waiting in RAM for the database (default: 10000; values below 100 are ignored). Each flush writes only a few dozen rows per round trip, so a slow or failing database would otherwise let this queue grow without limit. When it is full, new logs are dropped (a rate-limited warning shows how many); statistics from cache-hit counters are unaffected.
# Số dòng log tối đa chờ ghi trong RAM (mặc định: 10000; giá trị dưới 100 bị bỏ qua). Mỗi lần flush chỉ ghi vài chục dòng, nên khi database chậm hoặc lỗi kéo dài hàng đợi sẽ phình vô hạn. Khi đầy, log mới bị bỏ (có cảnh báo giới hạn tần suất cho biết số dòng đã bỏ). Mỗi dòng log chiếm khoảng 1 KB RAM.
# LOG_QUEUE_MAX_ROWS=10000

# Maximum expired log rows deleted per cleanup cycle (default: 0 = unlimited, cleans all expired logs in chunks).
# Giới hạn trần số dòng log được xoá trong một lượt dọn dẹp (mặc định: 0 = không giới hạn, dọn sạch toàn bộ log hết hạn).
# LOG_CLEANUP_BATCH_LIMIT=0

# Daily hard cap on expired log rows deleted across all profiles (default: 0 = unlimited on local SQLite; metered D1 uses 20000).
# Hạn mức xoá log tối đa cả ngày (24 giờ) (mặc định: 0 = không giới hạn trên Serverfull; chỉ Cloudflare D1 mới cần đặt hạn mức).
# LOG_CLEANUP_DAILY_BUDGET=0

# Minimum query count threshold for domain hourly rollup aggregation (default: 1, filters single-query noise domains).
# Ngưỡng số lượng truy vấn tối thiểu của một tên miền để tổng hợp vào báo cáo thống kê theo giờ (mặc định: 1, lọc bỏ tên miền rác chỉ xuất hiện 1 lần).
# DOMAIN_ROLLUP_MIN_COUNT=1

# Minimum pause in seconds between two manual clicks on the Refresh button of Query Logs and Analytics (default: 3, 0 = no limit). Applies per user, per profile and per tab; during the pause the button is disabled with a countdown and the server answers 429. Normal loading, scrolling, searching and filtering are not affected.
# Thời gian nghỉ tối thiểu (giây) giữa hai lần bấm nút Refresh ở tab Query Logs và Analytics (mặc định: 3, 0 = không giới hạn). Tính riêng cho từng người dùng, từng profile và từng tab; trong lúc chờ nút bị khoá kèm đếm ngược và server trả về 429. Việc tải, cuộn, tìm kiếm và lọc thông thường không bị ảnh hưởng.
# REFRESH_COOLDOWN_SEC=3

# ------------------------------------------------------------------------------
# 12. Authentication Rate Limits / Giới hạn tần suất xác thực và chống dò mật khẩu
# ------------------------------------------------------------------------------
# Maximum failed login attempts allowed per IP within the window before temporary lockout (default: 10).
# Số lần đăng nhập sai tối đa của mỗi IP trước khi bị khoá tạm thời (mặc định: 10).
# LOGIN_MAX_ATTEMPTS=10

# Login lockout window duration in seconds (default: 900 = 15 minutes).
# Khoảng thời gian khoá đăng nhập tạm thời tính bằng giây (mặc định: 900 = 15 phút).
# LOGIN_LOCK_WINDOW_SEC=900

# Maximum account sign-ups allowed per IP within the window (default: 10).
# Số lượt đăng ký tài khoản mới tối đa cho mỗi IP trong một khoảng thời gian (mặc định: 10).
# SIGNUP_MAX_PER_WINDOW=10

# Sign-up rate limiting window duration in seconds (default: 60).
# Khoảng thời gian tính giới hạn đăng ký tài khoản tính bằng giây (mặc định: 60).
# SIGNUP_WINDOW_SEC=60

# Maximum password reset attempts allowed per IP within the window (default: 10).
# Số lần yêu cầu đặt lại mật khẩu tối đa của mỗi IP trong một khoảng thời gian (mặc định: 10).
# FORGOT_PASSWORD_MAX_ATTEMPTS=10

# Password reset rate limiting window duration in seconds (default: 600 = 10 minutes).
# Khoảng thời gian tính giới hạn đặt lại mật khẩu tính bằng giây (mặc định: 600 = 10 phút).
# FORGOT_PASSWORD_WINDOW_SEC=600

# Maximum failed session-refresh attempts allowed per IP within the window (default: 20).
# Số lần làm mới phiên đăng nhập thất bại tối đa của mỗi IP trước khi bị chặn (mặc định: 20).
# REFRESH_MAX_FAILURES=20

# Session-refresh rate limiting window duration in seconds (default: 60).
# Khoảng thời gian tính giới hạn làm mới phiên thất bại tính bằng giây (mặc định: 60).
# REFRESH_WINDOW_SEC=60

# Wrong unlock-PIN attempts allowed before the session is destroyed and user logged out (default: 3).
# Số lần nhập sai mã PIN tối đa trước khi phiên bị huỷ và người dùng bị đăng xuất (mặc định: 3).
# PIN_MAX_ATTEMPTS=3

# Time window in seconds for tracking wrong PIN attempts (default: 900 = 15 minutes).
# Khoảng thời gian ghi nhớ các lần nhập sai mã PIN tính bằng giây (mặc định: 900 = 15 phút).
# PIN_LOCK_WINDOW_SEC=900

# Timeout in milliseconds for Passkey / WebAuthn user interaction prompt (default: 60000 = 60s, min 1000).
# Thời gian tối đa chờ người dùng thao tác xác thực Passkey / WebAuthn (mili giây, mặc định: 60000 = 60 giây).
# WEBAUTHN_TIMEOUT_MS=60000

# ------------------------------------------------------------------------------
# 13. Preset Upstream Services & External Filters / Danh sách máy chủ và bộ lọc gợi ý sẵn
# ------------------------------------------------------------------------------
# Built-in upstream DNS resolvers selectable in the dashboard (JSON array string).
# Danh sách các máy chủ DNS thượng nguồn dựng sẵn để người dùng chọn trên giao diện web (chuỗi JSON).
# PRESET_UPSTREAMS='[{"label":"Cloudflare Gateway","url":"https://bu0eg1tdzu.cloudflare-gateway.com/dns-query"},{"label":"AdGuard DNS","url":"https://dns.adguard-dns.com/dns-query"},{"label":"Quad9","url":"https://dns.quad9.net/dns-query"},{"label":"Quad9 Secured","url":"https://dns9.quad9.net/dns-query"},{"label":"Quad9 Unsecured","url":"https://dns10.quad9.net/dns-query"},{"label":"Quad9 Secured w/ ECS","url":"https://dns11.quad9.net/dns-query"},{"label":"Google Public DNS","url":"https://dns.google/dns-query"},{"label":"Cloudflare","url":"https://cloudflare-dns.com/dns-query"},{"label":"Cloudflare Malware Blocking","url":"https://security.cloudflare-dns.com/dns-query"},{"label":"Cloudflare Family","url":"https://family.cloudflare-dns.com/dns-query"},{"label":"OpenDNS","url":"https://doh.opendns.com/dns-query"},{"label":"CleanBrowsing Family","url":"https://doh.cleanbrowsing.org/doh/family-filter"},{"label":"NextDNS","url":"https://dns.nextdns.io/dns-query"}]'

# Recommended blocklists and whitelists selectable in the dashboard (JSON array string).
# Danh sách các bộ lọc chặn và ngoại lệ phổ biến được gợi ý sẵn trên giao diện web (chuỗi JSON).
# PRESET_EXTERNAL_FILTERS='[{"label":"Blocklist ABPVN, AdGuard DNS, 1Hosts Lite","url":"https://lists.bibica.net/blocklists.txt"},{"label":"Whitelist","url":"https://lists.bibica.net/whitelist.txt"},{"label":"DNS Rewrites","url":"https://lists.bibica.net/rewrites.txt"},{"label":"HaGeZi Multi LIGHT: Basic protection (ads, trackers, telemetry)","url":"https://lists.bibica.net/hagezi_light.txt"},{"label":"HaGeZi Multi NORMAL: All-round protection","url":"https://lists.bibica.net/hagezi_multi.txt"},{"label":"HaGeZi Multi PRO: Extended protection (recommended)","url":"https://lists.bibica.net/hagezi_pro.txt"},{"label":"HaGeZi Multi PRO++: Advanced protection (more aggressive)","url":"https://lists.bibica.net/hagezi_pro_plus.txt"},{"label":"HaGeZi Multi ULTIMATE: Maximum protection (most aggressive)","url":"https://lists.bibica.net/hagezi_ultimate.txt"},{"label":"HaGeZi Threat Intelligence Feeds (Medium): Malware and phishing protection","url":"https://lists.bibica.net/hagezi_tif_medium.txt"},{"label":"HaGeZi NSFW: Adult content blocker","url":"https://lists.bibica.net/hagezi_nsfw.txt"},{"label":"StevenBlack Unified Hosts: Adware and malware","url":"https://lists.bibica.net/stevenblack_unified.txt"},{"label":"OISD Big: Ads, trackers, phishing and malware","url":"https://lists.bibica.net/oisd_big.txt"},{"label":"OISD NSFW: Adult content blocker","url":"https://lists.bibica.net/oisd_nsfw.txt"},{"label":"Local & Router Domains","url":"https://lists.bibica.net/local_domains.txt"},{"label":"VeleSila yhosts: Chinese ads, trackers and malware","url":"https://lists.bibica.net/velesila_yhosts.txt"}]'

# Filter list URLs automatically assigned to newly registered profiles (comma/newline-separated or JSON array).
# Danh sách URL bộ lọc tự động kích hoạt cho mọi profile mới đăng ký (ngăn cách bằng dấu phẩy, dòng mới hoặc JSON).
# DEFAULT_PROFILE_FILTER_URLS='https://lists.bibica.net/blocklists.txt,https://lists.bibica.net/whitelist.txt,https://lists.bibica.net/rewrites.txt'

# Shared global system filter URLs preloaded into RAM for all profiles (Tier 1 filtering, defaults to PRESET_EXTERNAL_FILTERS if empty).
# Danh sách URL bộ lọc hệ thống dùng chung được nạp sẵn vào RAM cho mọi profile (tầng lọc Tier 1, để trống sẽ lấy từ PRESET_EXTERNAL_FILTERS).
# SYSTEM_FILTER_URLS=''

# Outer SNI domains used for Encrypted Client Hello (ECH) fronting (JSON array string).
# Danh sách tên miền ngụy trang outer SNI dùng cho công nghệ mã hoá ECH (chuỗi JSON).
# PRESET_ECH_FRONTING_DOMAINS='["cloudflare-ech.com","crypto.cloudflare.com","one.one.one.one","www.cloudflare.com","encryptedsni.com","cdnjs.com"]'

# ------------------------------------------------------------------------------
# 14. UI & Branding Customization / Tùy biến giao diện và thương hiệu
# ------------------------------------------------------------------------------
# Application name displayed in the top-left sidebar and browser title (default: "DNS Shield").
# Tên ứng dụng hiển thị ở góc trên bên trái thanh điều hướng và tiêu đề trình duyệt (mặc định: "DNS Shield").
# APP_NAME="DNS Shield"

# Custom logo image URL for the sidebar and login screens. Leave empty to use the logo bundled in the app (web/src/assets).
# Đường dẫn logo hiển thị ở thanh điều hướng và màn hình đăng nhập. Để trống sẽ dùng logo có sẵn trong app (web/src/assets).
# APP_LOGO_URL=""

# Custom favicon URL for browser tabs (default: "/favicon.png", served from web/public).
# Đường dẫn biểu tượng favicon trên tab trình duyệt (mặc định: "/favicon.png", lấy từ web/public).
# APP_FAVICON_URL="/favicon.png"

# Enable or disable the GitHub Corner ribbon in the bottom-right corner (default: true).
# Bật hoặc tắt biểu tượng GitHub ở góc dưới bên phải giao diện (mặc định: true, đặt false để ẩn).
# GITHUB_CORNER_ENABLED=true

# Destination URL when clicking the GitHub ribbon (default: "https://github.com/bibicadotnet/ObexDNS").
# Đường dẫn khi bấm vào biểu tượng GitHub ở góc dưới bên phải (mặc định: "https://github.com/bibicadotnet/ObexDNS").
# GITHUB_CORNER_URL="https://github.com/bibicadotnet/ObexDNS"

# Package download URL for Windows DoH & Zapret DPI bypass installer (default: GitHub Releases).
# Đường dẫn tải gói cài đặt dnsproxy & Zapret DPI bypass cho Windows (mặc định từ GitHub Releases).
# WINDOWS_TOOLS_URL="https://github.com/bibicadotnet/ObexDNS/releases/download/windows-tools-setup/windows-tools-setup.zip"

# ------------------------------------------------------------------------------
# 15. Connection Guard (country filter & rate limit) / Bảo vệ kết nối (lọc quốc gia và giới hạn tốc độ)
# ------------------------------------------------------------------------------
# Applies to DoT, HTTP and HTTPS (DoH and Web Dashboard). UDP port 53 is NOT protected. Both switches default to off: nothing runs.
# Áp dụng cho DoT, HTTP và HTTPS (DoH và Web Dashboard). UDP cổng 53 KHÔNG được bảo vệ. Cả hai công tắc mặc định tắt: không có gì chạy.
# Private/loopback addresses (127/8, 10/8, 172.16/12, 192.168/16) and the allowlist are never counted or blocked.
# Địa chỉ nội bộ/loopback (127/8, 10/8, 172.16/12, 192.168/16) và allowlist không bao giờ bị đếm hay chặn.

# Only accept new connections from the countries listed in ALLOW_COUNTRIES (default: false). Fails open while the country lists are missing or still downloading.
# Chỉ nhận kết nối mới từ các nước trong ALLOW_COUNTRIES (mặc định: false). Cho qua toàn bộ khi danh sách nước còn thiếu hoặc đang tải.
# ENABLE_ALLOW_COUNTRIES=false

# Allowed ISO country codes, comma separated (default: VN,SG,JP,HK).
# Mã quốc gia ISO được phép, phân cách bằng dấu phẩy (mặc định: VN,SG,JP,HK).
# ALLOW_COUNTRIES=VN,SG,JP,HK

# Per-IP rate limit (default: false). Two independent token buckets: new connections and requests.
# Giới hạn tốc độ theo từng IP (mặc định: false). Hai bucket token độc lập: kết nối mới và request.
# ENABLE_RATE_LIMIT=false

# New connections per second per IP, and the burst size (default: 500 / 5000).
# Số kết nối mới mỗi giây trên mỗi IP và burst tối đa (mặc định: 500 / 5000).
# RATE_LIMIT_TCP=500
# BURST_TCP=5000

# Requests (DNS queries / HTTP requests) per second per IP, and the burst size (default: 2000 / 20000).
# Số request (truy vấn DNS / HTTP) mỗi giây trên mỗi IP và burst tối đa (mặc định: 2000 / 20000).
# RATE_LIMIT_REQ=2000
# BURST_REQ=20000

# Seconds an IP stays penalised after running out of tokens; every new attempt extends it (default: 5, minimum: 1).
# Số giây IP bị phạt sau khi hết token; mỗi lần thử lại sẽ kéo dài thêm (mặc định: 5, tối thiểu 1).
# PENALTY_TIME=5

# IPs or CIDRs that always pass, comma separated (default: 217.15.166.168). Takes effect immediately at startup.
# IP hoặc CIDR luôn được cho qua, phân cách bằng dấu phẩy (mặc định: 217.15.166.168). Có hiệu lực ngay khi khởi động.
# ALLOWLIST_IPS=217.15.166.168

# URLs of plain-text lists (one IP or CIDR per line) merged into the allowlist, comma separated (default: HetrixTools uptime monitor IPs). Empty = none. Editing or removing URLs takes effect at the next start: the list is re-downloaded immediately (an empty value also removes the previously downloaded IPs).
# Các URL danh sách dạng văn bản (mỗi dòng một IP hoặc CIDR) được gộp vào allowlist, phân cách bằng dấu phẩy (mặc định: IP monitor của HetrixTools). Để trống = không dùng. Sửa hoặc xóa URL có hiệu lực ở lần khởi động kế tiếp: danh sách được tải lại ngay (để trống cũng xóa các IP đã tải trước đó).
# ALLOWLIST_URLS=https://hetrixtools.com/resources/uptime-monitor-only-ips.txt

# Sources of per-country IPv4 lists, comma separated. {cc} = lower-case code, {CC} = upper-case code. Results from all sources are merged. Editing the sources takes effect at the next start: the country lists are re-downloaded immediately.
# Nguồn danh sách IPv4 theo nước, phân cách bằng dấu phẩy. {cc} = mã chữ thường, {CC} = mã chữ hoa. Kết quả của mọi nguồn được gộp lại. Sửa nguồn có hiệu lực ở lần khởi động kế tiếp: danh sách nước được tải lại ngay.
# GUARD_GEO_SOURCES=https://raw.githubusercontent.com/ipverse/rir-ip/refs/heads/master/country/{cc}/ipv4-aggregated.txt,https://www.ipdeny.com/ipblocks/data/countries/{cc}.zone,https://raw.githubusercontent.com/ipverse/geo-ip-blocks/master/country/{cc}/{cc}-ipv4.txt,https://raw.githubusercontent.com/bibicadotnet/IPinfo-VietNam/main/country/{cc}.txt

# How often to refresh the country lists and the allowlist, in hours (default: 24).
# Chu kỳ cập nhật danh sách nước và allowlist, tính bằng giờ (mặc định: 24).
# GUARD_SYNC_INTERVAL_HOURS=24

# Minutes to wait before retrying after a failed sync (default: 30).
# Số phút chờ trước khi thử lại sau khi sync lỗi (mặc định: 30).
# GUARD_SYNC_RETRY_MINUTES=30

# Maximum consecutive short retries before falling back to GUARD_SYNC_INTERVAL_HOURS (default: 3, 0 = no short retries).
# Số lần thử lại ngắn tối đa liên tiếp trước khi lùi về chu kỳ GUARD_SYNC_INTERVAL_HOURS (mặc định: 3, 0 = không thử lại ngắn).
# GUARD_SYNC_MAX_RETRIES=3

# Timeout for each source download in milliseconds (default: 5000, minimum: 500).
# Thời gian chờ tối đa cho mỗi nguồn tải về, tính bằng mili giây (mặc định: 5000, tối thiểu 500).
# GUARD_FETCH_TIMEOUT_MS=5000

# A freshly downloaded country list is rejected (the old one is kept) when it has fewer merged ranges than this (default: 100).
# Danh sách nước mới tải bị từ chối (giữ bản cũ) nếu số dải sau khi gộp ít hơn mức này (mặc định: 100).
# GUARD_MIN_RANGES=100

# ...or fewer than this fraction of the ranges currently in use (default: 0.5).
# ...hoặc ít hơn tỉ lệ này so với số dải đang dùng (mặc định: 0.5).
# GUARD_MIN_RANGES_RATIO=0.5

# Hard limit of tracked IPs in RAM (default: 100000, minimum: 1000). When full, the oldest entry not under penalty is dropped.
# Giới hạn cứng số IP được theo dõi trong RAM (mặc định: 100000, tối thiểu 1000). Khi đầy, entry cũ nhất không bị phạt sẽ bị xoá.
# GUARD_MAX_ENTRIES=100000

# Seconds of inactivity after which an IP entry is removed, if it is no longer penalised (default: 300).
# Số giây không hoạt động để xoá entry của IP, nếu IP không còn bị phạt (mặc định: 300).
# GUARD_IDLE_TTL_SEC=300

# CPU pacing of the guard's background work (parsing, merging and saving downloaded lists, sweeping idle IPs). Each slice of work runs for at most this many milliseconds, then the server sleeps so DNS / HTTP queries keep flowing; the longest stall a query can see is about one slice (default: 2, minimum: 0.5). Time based on purpose: a fixed item count costs very different time on different CPUs.
# Điều tiết CPU cho việc chạy nền của guard (phân tích, gộp và lưu danh sách vừa tải, quét IP không hoạt động). Mỗi lát công việc chạy tối đa chừng này mili-giây rồi server nghỉ để truy vấn DNS / HTTP được phục vụ; truy vấn bị đứng lâu nhất khoảng một lát (mặc định: 2, tối thiểu 0.5). Tính theo thời gian chủ ý: cùng số mục nhưng tốn thời gian rất khác nhau tuỳ CPU.
# GUARD_YIELD_SLICE_MS=2

# Pause in milliseconds between two slices of that work (default: 10, minimum: 0). A longer pause lowers the CPU share taken (slice / (slice + pause)) but makes a sync take longer; it only affects the background sync, never connection checks.
# Thời gian nghỉ giữa hai lát (mili-giây, mặc định: 10, tối thiểu 0). Nghỉ lâu hơn thì phần CPU bị chiếm giảm (lát / (lát + nghỉ)) nhưng sync lâu hơn; chỉ ảnh hưởng việc sync chạy nền, không ảnh hưởng việc kiểm tra kết nối.
# GUARD_YIELD_SLEEP_MS=10

# true: only log "would block <ip> <reason>"; nothing is closed and no penalty is set. Use it to tune limits safely (default: false).
# true: chỉ ghi log "would block <ip> <lý do>"; không đóng kết nối và không phạt. Dùng để chỉnh ngưỡng an toàn (mặc định: false).
# GUARD_DRY_RUN=false

# ------------------------------------------------------------------------------
# 16. Local GeoIP Database (ip.mmdb) / Database GeoIP cục bộ (ip.mmdb)
# ------------------------------------------------------------------------------
# GeoIP for Query Logs, Analytics and the Setup Guide is answered from the local unified ip.mmdb database.
# By default, the unified ip.mmdb archive (IPv4 + IPv6 City, ASN, Anycast, CDN/Proxy/VPN flags) is downloaded
# automatically from https://mmdb.bibica.net/ip.mmdb.tar.gz without credentials.
# GeoIP cho Nhật ký truy vấn, Phân tích và Hướng dẫn cài đặt được tra từ database ip.mmdb ngay trên server.
# Mặc định hệ thống tự tải bản nén gộp ip.mmdb (IPv4 + IPv6 City, ASN, Anycast, cờ CDN/Proxy/VPN) từ
# https://mmdb.bibica.net/ip.mmdb.tar.gz mà không cần tài khoản.

# Download URL of the unified ip.mmdb (.tar.gz archive or direct .mmdb). Set to "none" to disable auto-download.
# URL tải database gộp ip.mmdb (file nén .tar.gz hoặc file .mmdb trực tiếp). Đặt "none" để tắt tự động tải.
# GEOIP_DB_URL=https://mmdb.bibica.net/ip.mmdb.tar.gz

# Folder of the .mmdb files (default: "geoip" next to the SQLite database, /data/geoip in Docker). Not included in backups.
# An ip.mmdb placed here by hand is loaded at startup.
# Thư mục chứa file .mmdb (mặc định: "geoip" cạnh file database SQLite, trong Docker là /data/geoip). Không nằm trong bản sao lưu.
# File ip.mmdb tự chép vào đây được nạp khi khởi động.
# GEOIP_DATA_DIR=/data/geoip

# How often to look for a new release, in hours (default: 24). Only the small .sha256 file is fetched when nothing changed.
# Chu kỳ kiểm tra bản mới, tính bằng giờ (mặc định: 24). Không có gì mới thì chỉ tải file .sha256 nhỏ.
# GEOIP_SYNC_INTERVAL_HOURS=24

# Minutes to wait before retrying after a failed update (default: 30). The current database stays in use.
# Số phút chờ trước khi thử lại sau khi cập nhật lỗi (mặc định: 30). Database đang dùng được giữ nguyên.
# GEOIP_SYNC_RETRY_MINUTES=30

# Maximum consecutive short retries before falling back to GEOIP_SYNC_INTERVAL_HOURS (default: 3, 0 = no short retries).
# Số lần thử lại ngắn tối đa liên tiếp trước khi lùi về chu kỳ GEOIP_SYNC_INTERVAL_HOURS (mặc định: 3, 0 = không thử lại ngắn).
# GEOIP_SYNC_MAX_RETRIES=3

# A download is abandoned when no data arrives for this many milliseconds (default: 30000, minimum: 500).
# Huỷ lượt tải khi không nhận được dữ liệu trong chừng này mili-giây (mặc định: 30000, tối thiểu 500).
# GEOIP_FETCH_TIMEOUT_MS=30000

# CPU / disk pacing of downloading and unpacking: size in KB of the compressed archive handled between two pauses
# (default: 256, minimum: 16). A smaller chunk means a lighter load and a slower update.
# Điều tiết CPU / đĩa khi tải và giải nén: số KB của file nén được xử lý giữa hai lần nghỉ (mặc định: 256, tối thiểu 16).
# Khúc nhỏ hơn thì nhẹ máy hơn nhưng cập nhật chậm hơn.
# GEOIP_YIELD_CHUNK_KB=256

# Pause in milliseconds after each of those chunks (default: 10, minimum: 0).
# Thời gian nghỉ (mili-giây) sau mỗi khúc đó (mặc định: 10, tối thiểu 0).
# GEOIP_YIELD_SLEEP_MS=10
`;

/**
 * Initializes or seeds a persistent configuration file with the default template.
 *
 * @param targetPath - Absolute or relative file path to write.
 * @param force - If true, overwrite existing file.
 * @returns Object with success flag and message.
 */
export function writeDefaultConfigFile(targetPath: string, force: boolean = false): { created: boolean; path: string } {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  }

  if (fs.existsSync(targetPath) && !force) {
    return { created: false, path: targetPath };
  }

  fs.writeFileSync(targetPath, DEFAULT_ENV_SERVERFULL_TEMPLATE, { encoding: 'utf-8', mode: 0o644 });
  if (process.platform === 'linux' && process.env.SUDO_USER && process.env.SUDO_USER !== 'root') {
    const sudoUser = process.env.SUDO_USER.trim();
    if (/^[a-zA-Z0-9._-]+$/.test(sudoUser)) {
      try {
        execFileSync('chown', [sudoUser, targetPath]);
      } catch {}
    }
  }
  return { created: true, path: targetPath };
}
