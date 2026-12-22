# Hướng dẫn thao tác trên website Clucky

## 1. Chọn chi nhánh, xem thực đơn và đặt món
- **Danh sách cửa hàng (`/stores`)**: Xem địa chỉ, giờ mở cửa và trạng thái hoạt động của từng chi nhánh.
- **Thực đơn (`/menu`) & chi tiết món (`/menu/[slug]`)**: Chọn chi nhánh muốn đặt để cập nhật giá và tình trạng còn món/hết món theo chi nhánh; xem mức độ cay, lượng calo (kcal), tùy chọn và topping trước khi thêm vào giỏ.
- **Giỏ hàng (`/cart`) & Thanh toán (`/checkout`)**: Kiểm tra các món trong giỏ (tất cả món phải thuộc cùng một chi nhánh), chọn hình thức **Giao tận nơi (`DELIVERY`)** hoặc **Nhận tại cửa hàng (`PICKUP`)**, áp dụng voucher/điểm tích lũy, và chọn thanh toán **COD** hoặc **Chuyển khoản VietQR (`BANK_TRANSFER`)**.

## 2. Theo dõi đơn, hủy đơn và yêu cầu hoàn tiền
- **Lịch sử đơn hàng (`/orders`)**: Đăng nhập để xem tất cả đơn, lọc theo trạng thái (`ACTIVE`, `COMPLETED`, `CANCELLED`, `DELIVERY_FAILED`), ngày đặt, phương thức thanh toán, hoặc tìm theo mã đơn.
- **Chi tiết đơn hàng (`/orders/[id]`)**:
  - **Theo dõi tiến trình**: Trạng thái đơn tự động cập nhật (và xem tiến trình giao hàng nếu là đơn giao tận nơi).
  - **Tự hủy đơn**: Khi đơn ở trạng thái **Chờ thanh toán (`PENDING_PAYMENT`)** hoặc **Đã xác nhận (`CONFIRMED`)** trước khi bếp chế biến, bấm nút **Hủy đơn**, nhập lý do và xác nhận.
  - **Yêu cầu hoàn tiền**: Với đơn chuyển khoản **`BANK_TRANSFER`** đã bị hủy hợp lệ hoặc giao thất bại (`DELIVERY_FAILED`), mở chi tiết đơn tại `/orders/[id]`, bấm **Yêu cầu hoàn tiền** và nhập mã/tên ngân hàng, số tài khoản, tên chủ tài khoản và lý do hoàn tiền.
  - **Cập nhật thông tin ngân hàng**: Nếu yêu cầu hoàn tiền ở trạng thái chờ bổ sung thông tin ngân hàng (`WAITING_BANK_DETAILS`), bạn có thể cập nhật trực tiếp ngay trên trang chi tiết đơn.
  - **Xem kết quả hoàn tiền**: Khi trạng thái là **`REFUNDED`**, trang chi tiết đơn hiển thị số tiền đã hoàn, thông tin ngân hàng và ảnh minh chứng chuyển khoản.
  - **Đặt lại & đánh giá**: Đơn đã kết thúc có nút đặt lại nhanh; đơn hoàn tất có thể đánh giá món ăn.

## 3. Tài khoản, bảo mật và xác thực OTP
- **Đăng nhập (`/login`) & Đăng ký (`/register`)**: Tạo hoặc đăng nhập tài khoản khách hàng. Nếu hệ thống yêu cầu xác thực mã OTP, thực hiện tại **`/verify-otp`**.
- **Quên mật khẩu (`/forgot-password` → `/reset-password`)**: Nhập thông tin nhận mã OTP để đặt lại mật khẩu mới.
- **Quản lý tài khoản (`/account`)**: Sau khi đăng nhập, bạn có thể cập nhật hồ sơ cá nhân, xác thực email hoặc số điện thoại bằng mã OTP, **đổi mật khẩu bằng mã OTP**, và quản lý/chọn địa chỉ giao hàng mặc định.

## 4. Điểm thành viên, ưu đãi, thông báo và điều khoản
- **Tích điểm Clucky Club (`/loyalty`)**: Xem số điểm hiện tại, hạng thành viên (`MEMBER`, `SILVER`, `GOLD`) và lịch sử điểm.
- **Ví Voucher (`/vouchers`)**: Xem ưu đãi công khai và nhận/quản lý voucher cá nhân.
- **Thông báo (`/notifications`)**: Xem các thông báo cập nhật đơn hàng và hệ thống.
- **Pháp lý (`/terms-of-service`, `/privacy-policy`)**: Xem Điều khoản dịch vụ và Chính sách bảo mật mới nhất do Clucky công bố.
