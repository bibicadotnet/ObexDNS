# ObexDNS (Serverfull Mode)

Bản fork từ [DNS-Worker](https://github.com/Oppidi/DNS-Worker), tối ưu chuyên biệt cho chế độ **Serverfull / Docker** với cấu trúc volume tinh gọn, tự động cấp phát SSL Wildcard qua Cloudflare DNS, và tự động sao lưu / khôi phục dữ liệu qua Cloudflare R2 / S3.

---

## 1. Cấu trúc lưu trữ dữ liệu (`/data`)

Hệ thống gom toàn bộ dữ liệu vào **1 volume duy nhất (`/data`)**:

```text
/data
├── dns_worker.sqlite          # SQLite database chính (profiles, rules, users, logs)
├── .jwt_secret                # Khóa bí mật ký session JWT
├── config/
│   ├── .env                   # Cấu hình tuỳ chỉnh của người dùng (ưu tiên cao nhất, được sao lưu)
│   └── .env.bak               # Bản trước lần tự thêm biến mới gần nhất (không sao lưu)
├── ssl/
│   ├── fullchain.pem          # Chứng chỉ TLS (tự reload khi được gia hạn)
│   └── privkey.pem            # Khóa riêng TLS
└── acme/                      # Dữ liệu tài khoản acme.sh (được bảo vệ, chmod 700)
```

---

## 2. Cách chạy nhanh qua Docker

### Chạy bằng lệnh `docker run`:

```bash
docker run -d \
  --name dns-worker \
  --restart unless-stopped \
  -p 53:53/udp \
  -p 853:853/tcp \
  -p 80:80/tcp \
  -p 443:443/tcp \
  -v dns_worker_data:/data \
  -e SERVERFULL_DOT_DOMAIN=dns.example.com \
  -e CLOUDFLARE_API_TOKEN=your_cf_api_token \
  bibica/obexdns:latest
```

### Chạy bằng `docker-compose.yml`:

```yaml
services:
  obexdns:
    image: bibica/obexdns:latest
    container_name: dns-worker
    restart: unless-stopped
    ports:
      - "53:53/udp"
      - "853:853/tcp"
      - "80:80/tcp"
      - "443:443/tcp"
    volumes:
      - dns_worker_data:/data
    environment:
      # --- Tự động cấp & gia hạn SSL Let's Encrypt Wildcard ---
      - SERVERFULL_DOT_DOMAIN=dns.example.com
      - CLOUDFLARE_API_TOKEN=your_cloudflare_dns_edit_api_token
      - SSL_RENEW_CRON=23 3 * * *         # 03:23 UTC hàng ngày

      # --- Tự động sao lưu & khôi phục Cloudflare R2 / S3 (Private 100%) ---
      - BACKUP_CRON=0 2 * * *             # 02:00 UTC hàng ngày
      - BACKUP_KEEP_DAYS=30               # Giữ 30 ngày gần nhất
      - BACKUP_S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
      - BACKUP_S3_BUCKET=my-dns-backup
      - BACKUP_S3_REGION=auto
      - BACKUP_S3_ACCESS_KEY_ID=your_r2_access_key
      - BACKUP_S3_SECRET_ACCESS_KEY=your_r2_secret_key
      - BACKUP_S3_PREFIX=obexdns

volumes:
  dns_worker_data:
```

---

## 3. Tính năng tự động cấp & gia hạn SSL (Cloudflare DNS-01)

- **Cấp tự động:** Khi có `SERVERFULL_DOT_DOMAIN` và `CLOUDFLARE_API_TOKEN` (yêu cầu quyền `Zone -> DNS -> Edit`), container tự động đăng ký chứng chỉ Wildcard cho cả domain chính và subdomains (`dns.example.com` và `*.dns.example.com`).
- **Nhiều domain:** `CERTBOT_DOMAINS` (nếu có) là danh sách domain *thêm vào*; chứng chỉ phủ hợp của `CERTBOT_DOMAINS` và `SERVERFULL_DOT_DOMAIN`. Domain đứng đầu trong `CERTBOT_DOMAINS` là tên định danh chứng chỉ của acme.sh, nên đừng đổi thứ tự nếu không cần.
- **Khởi động an toàn:** Nếu đã có chứng chỉ còn hạn > 7 ngày, có khóa riêng và danh sách tên khớp chính xác với cấu hình, container bỏ qua không gọi mạng. Nếu danh sách tên thay đổi (thêm hoặc bớt domain), chứng chỉ được cấp lại cho khớp. Nếu có lỗi mạng hoặc rate limit khi cấp lần đầu, container vẫn khởi động để phục vụ UDP/HTTP bình thường.
- **Tự động gia hạn:** Cron nội bộ chạy kiểm tra định kỳ (mặc định 03:23 UTC). Khi chứng chỉ còn dưới 1/3 vòng đời, script sẽ tự động gia hạn và ghi đè nguyên tử. ObexDNS sẽ tự động nạp chứng chỉ mới mà không cần restart container.

---

## 4. Tự động sao lưu & Di dời (Disaster Recovery) với Cloudflare R2 / S3

- **Snapshot an toàn tuyệt đối:** Chụp bản sao lưu bằng `VACUUM INTO` (một transaction đọc duy nhất, không bị khởi động lại khi ứng dụng đang ghi), kiểm tra `quick_check` và kiểm tra lại file nén trước khi tải lên. Nén bằng `zstd` ở mức ưu tiên CPU thấp nhất. Bản lỗi không bao giờ ghi đè `latest`.
- **Lưu trữ riêng tư (Private 100%):** Dùng chữ ký số AWS SigV4 trực tiếp từ container. Bucket của bạn hoàn toàn bảo mật, không cần mở Public URL.
- **Upload kép & Tự dọn dẹp:** Mỗi ngày tự upload 1 bản theo ngày giờ (`obexdns_backup_YYYYMMDD_HHMMSS.tar.zst`) và 1 bản cố định (`latest.tar.zst`). Tự động xóa các bản cũ hơn `BACKUP_KEEP_DAYS`.
- **Tải bản sao lưu từ trang quản trị:** nút *Sao lưu ngay* chạy nền (theo dõi tiến trình trực tiếp), danh sách bản sao lưu hiển thị ngay trong trang và nút *Tải về* tải thẳng từ R2/S3 bằng đường dẫn ký sẵn có hạn 5 phút, VPS không phải truyền file.
- **Tự động khôi phục khi chuyển VPS (Zero-touch):** Khi dựng container trên VPS mới với cùng thông số S3 ở trên, container thấy database chưa có dữ liệu sẽ **tự động kết nối vào bucket private kéo `latest.tar.zst` về khôi phục database, phiên đăng nhập, chứng chỉ SSL và trạng thái acme.sh**. Chứng chỉ khôi phục còn hạn và khớp tên miền thì dùng lại luôn, không tốn lượt cấp của Let's Encrypt; nếu không khớp thì tự cấp lại.
- **Phạm vi sao lưu:** toàn bộ `/data` trừ `backups/`, `config/.env.bak` và file tạm/khóa, gồm cả `config/.env` của bạn. File mới thêm vào `/data` sau này tự động được sao lưu. Bản sao lưu chứa khóa riêng của chứng chỉ và các bí mật ghi trong `config/.env` (token Cloudflare, khóa S3) nên bucket phải để Private.
- **Khi nào khôi phục:** chỉ khi `dns_worker.sqlite` không tồn tại hoặc rỗng và có nguồn khôi phục: cấu hình S3 đầy đủ (`BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`) hoặc `DB_INIT_URL` dạng `http(s)://...`. S3 được thử trước; `DB_INIT_URL` dạng URL chỉ dùng khi S3 không tải được gì. Lúc đó ngoài database, mọi file trong bản sao lưu (`config/.env`, `ssl/`, `acme/`, ...) được khôi phục, **trừ file đã tồn tại trong `/data` thì giữ nguyên, không ghi đè**. Thông số S3 được đọc từ `environment:` hoặc từ `config/.env` có sẵn tại thời điểm đó (trước khi khôi phục).
- **Tự cập nhật `config/.env` theo image:** mỗi lần container khởi động (kể cả ngay sau khi khôi phục), biến nào file mẫu `.env.serverfull` của image có mà `config/.env` chưa có (cả dạng bật lẫn dạng `# BIEN=...` đang tắt) được chèn kèm chú thích, đúng vị trí như trong file mẫu. Giá trị, chú thích và biến tự thêm của bạn không bị sửa hay xoá. Mỗi lần có thay đổi, file cũ được giữ ở `config/.env.bak`. Việc này do `env-sync.mjs` làm, lỗi chỉ ghi cảnh báo và không chặn khởi động.
