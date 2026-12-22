# Clucky Website Operations Guide

## 1. Browsing branches, menu, and placing an order
- **Stores (`/stores`)**: Check branch addresses, opening hours, and current operating status.
- **Menu (`/menu`) & Dish Details (`/menu/[slug]`)**: Pick your preferred branch to see branch-specific prices and sold-out status; inspect spice level, calories (kcal), option groups, and toppings before adding to cart.
- **Cart (`/cart`) & Checkout (`/checkout`)**: Review your cart (all items must come from the same branch), choose **Delivery (`DELIVERY`)** or **Pickup (`PICKUP`)**, apply vouchers or loyalty points, and choose **COD** or **VietQR bank transfer (`BANK_TRANSFER`)**.

## 2. Tracking orders, cancelling, and requesting a refund
- **Order History (`/orders`)**: Sign in to view your orders, filter by status (`ACTIVE`, `COMPLETED`, `CANCELLED`, `DELIVERY_FAILED`), date, or payment method, and search by order code.
- **Order Details (`/orders/[id]`)**:
  - **Live tracking**: Order status updates automatically (with delivery tracking for delivery orders).
  - **Cancel an order**: While the order is **`PENDING_PAYMENT`** or **`CONFIRMED`** (before kitchen preparation starts), click **Cancel**, enter a cancellation reason, and confirm.
  - **Request a refund**: For paid **`BANK_TRANSFER`** orders that were validly cancelled or ended in **`DELIVERY_FAILED`**, open `/orders/[id]`, click **Request Refund**, and submit your bank name/BIN, account number, account holder name, and reason.
  - **Update bank details**: If a refund request asks for bank information (`WAITING_BANK_DETAILS`), update your details directly on the order detail page.
  - **View refund proof**: Once marked **`REFUNDED`**, the order page displays the refunded amount, recipient bank info, and transfer evidence image.
  - **Reorder & reviews**: Terminal orders can be reordered quickly; completed orders allow item reviews.

## 3. Account, security, and OTP verification
- **Sign in (`/login`) & Register (`/register`)**: Access or create a customer account. Complete OTP verification at **`/verify-otp`** when prompted.
- **Forgot password (`/forgot-password` → `/reset-password`)**: Request an OTP to reset your password.
- **Account settings (`/account`)**: Update your profile, verify your email or phone via OTP, **change your password via OTP**, and manage/set your default delivery address.

## 4. Loyalty points, vouchers, notifications, and legal policies
- **Clucky Club (`/loyalty`)**: Check your points balance, membership tier (`MEMBER`, `SILVER`, `GOLD`), and points history.
- **Vouchers (`/vouchers`)**: Browse public promotions and claim/manage personal vouchers.
- **Notifications (`/notifications`)**: View order and system notifications.
- **Legal (`/terms-of-service`, `/privacy-policy`)**: Read the latest published Terms of Service and Privacy Policy.
