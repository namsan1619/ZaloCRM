# Hướng dẫn đồng bộ ZaloCRM ↔ NghiaCRM

Tài liệu này mô tả cầu nối server-to-server giữa ZaloCRM và NghiaCRM. Cầu nối dùng header `x-crm-sso-secret`, không đưa secret xuống browser và có thể tắt nhanh bằng `CRM_SYNC_ENABLED=false`.

## Nguyên tắc dữ liệu

Hai hệ thống không ghi đè lẫn nhau trên cùng một nhóm trường:

| Nhóm dữ liệu | Hệ thống sở hữu | Quy tắc |
|---|---|---|
| `statusCode`, `name`, `phone` | NghiaCRM | NghiaCRM là nguồn chính; giá trị không rỗng được đẩy sang ZaloCRM khi định danh khớp. |
| `kbStatus`, `hasZalo`, `zaloUsername` | ZaloCRM | ZaloCRM suy ra từ Contact/Friend và đẩy sang NghiaCRM. |
| `zaloGlobalId` | ZaloCRM | Định danh ổn định xuyên tài khoản Zalo; NghiaCRM lưu giá trị này ở `Customer.zaloUid` để tương thích dữ liệu cũ. |

Không tạo Contact mới trong endpoint push danh tính nếu không tìm thấy định danh khớp. NghiaCRM tự lazy-create khách hàng theo luồng của nó.

## `kbStatus`

ZaloCRM tổng hợp trạng thái từ các Friend rows của Contact theo thứ tự ưu tiên sau:

1. Có `accepted` → `friend` (Đã kb).
2. Có `rejected`, `removed` hoặc `blocked` → `no_receive` (Ko nhận tin nhắn).
3. Có `pending_sent` hoặc `pending_received` → `request_sent` (Đã gửi kb).
4. Có hội thoại (`hasConversation`) → `messaged` (Đã gửi tin nhắn).
5. Không có tín hiệu trên → `not_sent` (Chưa gửi kb).

## Endpoint

### ZaloCRM nhận danh tính từ NghiaCRM

`POST /api/v1/crm/sync-identity`

- Header bắt buộc: `x-crm-sso-secret`.
- Body: `{ "zaloUid": string, "phone": string, "name": string }`.
- Match theo thứ tự: `zaloGlobalId`, `zaloUid` cũ, rồi `phoneNormalized`.
- Chỉ cập nhật phone/name khi giá trị từ NghiaCRM không rỗng.
- Response thành công: `{ matched: boolean, contactId: string | null }`.

### NghiaCRM kéo danh sách Contact từ ZaloCRM

`GET /api/v1/crm/contacts?limit=100&offset=0`

- Header bắt buộc: `x-crm-sso-secret`.
- Giới hạn tối đa 500 bản ghi mỗi lần gọi.
- Trả các Contact có `zaloGlobalId`, `zaloUid` hoặc `phoneNormalized`; loại Contact đã merge và Contact nhóm.
- Response gồm `items`, `total`, `zaloUid`, `zaloGlobalId`, `phone`, `phoneNormalized`, `displayName`, `zaloUsername`, `hasZalo`, `kbStatus` và `statusName`.

### ZaloCRM kéo khách hàng từ NghiaCRM

`POST /api/v1/crm/sync-customers`

- Người dùng ZaloCRM đã đăng nhập gọi route này bằng JWT và grant `contact.create`; route dùng `CRM_BASE_URL` để gọi NghiaCRM.
- Request outbound tới NghiaCRM dùng header `x-crm-sso-secret`; route M2M `/api/v1/crm/customers` được allowlist trong `middleware.ts`.
- Route NghiaCRM tự xác thực `x-crm-sso-secret` và trả các trường khách hàng, gồm `zaloUsername`, `hasZalo`, `kbStatus`, `statusLabel` và `ownerName`.
- ZaloCRM match theo `zaloGlobalId`, `zaloUid` và số điện thoại trước khi cập nhật Contact.

### SSO-lite giữa hai hệ thống

`GET /api/v1/crm/link`

- Dùng cùng `CRM_SSO_SECRET` để tạo liên kết từ ZaloCRM sang NghiaCRM.
- Đây là luồng đăng nhập/liên kết, không thay thế các endpoint đồng bộ dữ liệu.

### Route NghiaCRM cho batch customers

`GET /api/v1/crm/customers`

- Đây là endpoint M2M phía NghiaCRM, không yêu cầu cookie `nghia_session`.
- Chỉ được miễn middleware session vì handler vẫn kiểm tra `x-crm-sso-secret`.
- Middleware phải giữ path này trong `M2M_PATHS` nếu route được đổi hoặc thêm prefix.

## Biến môi trường

| Biến | Hệ thống | Mục đích |
|---|---|---|
| `CRM_SSO_SECRET` | Cả hai | Secret dùng chung cho các request server-to-server. Tạo bằng `openssl rand -hex 32`; không log và không đưa xuống browser. |
| `CRM_BASE_URL` | ZaloCRM | Base URL của NghiaCRM khi ZaloCRM gọi ngược sang CRM. Trong Docker local thường dùng `http://host.docker.internal:8090`. |
| `ZALO_CRM_BASE` | NghiaCRM | Base URL của ZaloCRM khi NghiaCRM gọi `/sync-identity` hoặc `/contacts`. |
| `CRM_SYNC_ENABLED` | Cả hai | Đặt `false` để tắt cầu nối trong tình huống rollback. Mặc định bật khi không đặt. |
| `CRM_SYNC_ORG_ID` | ZaloCRM | Ghim các request M2M vào đúng organization. Bắt buộc cấu hình ở production multi-tenant để secret không đọc/ghi Contact của tổ chức khác. |

`CRM_SSO_SECRET` phải giống hệt trên hai hệ thống. Các URL phải dùng địa chỉ mà container thực sự truy cập được, không dùng `localhost` để trỏ sang container khác.

## Thứ tự triển khai

1. NghiaCRM: áp dụng migration/schema cần thiết và triển khai route `GET /api/v1/crm/customers`.
2. NghiaCRM: cập nhật `middleware.ts` để `/api/v1/crm/customers` nằm trong `M2M_PATHS`, đồng thời giữ kiểm tra secret trong route handler.
3. ZaloCRM: triển khai các route đồng bộ và migration liên quan.
4. Cấu hình `CRM_SSO_SECRET`, `CRM_BASE_URL`, `ZALO_CRM_BASE`, `CRM_SYNC_ENABLED=true` và `CRM_SYNC_ORG_ID` đúng môi trường.
5. Kiểm tra hai chiều bằng một Contact/Customer thử nghiệm, sau đó mới bật luồng đồng bộ diện rộng.

Triển khai NghiaCRM trước để khi ZaloCRM bắt đầu gọi batch endpoint, route đích và middleware đã sẵn sàng.

## Rollback

Đặt `CRM_SYNC_ENABLED=false` trên hệ thống đang phát sinh lỗi, rồi restart/reload process để biến môi trường có hiệu lực. Các endpoint đồng bộ trả `503 crm_sync_disabled`; luồng dữ liệu chính và dữ liệu đã ghi trước đó không bị xoá.

Sau khi xử lý xong, bật lại `CRM_SYNC_ENABLED=true` và kiểm tra một batch nhỏ trước khi chạy đồng bộ đầy đủ. Nếu chưa thể xác định organization, không bỏ qua cảnh báo `CRM_SYNC_ORG_ID` trong production multi-tenant; cần cấu hình đúng org trước khi mở lại cầu nối.

## Giới hạn và lưu ý vận hành

- Batch `/contacts` phân trang sau khi lọc Contact nhóm ở phía ZaloCRM; `total` là tổng số Contact hợp lệ sau lọc.
- Các request M2M có rate limit riêng. Client nên retry có backoff, không gọi vòng lặp dày khi nhận `429`.
- Không đồng bộ nội dung hội thoại hoặc dữ liệu nhạy cảm ngoài các trường đã nêu.
- Không ghi secret vào log, file test, cookie jar hoặc commit.
- Khi chưa cấu hình `CRM_SYNC_ORG_ID`, ZaloCRM vẫn giữ tương thích với deployment cũ nhưng sẽ ghi cảnh báo một lần; đây không phải cấu hình đạt yêu cầu cô lập tenant cho production.
