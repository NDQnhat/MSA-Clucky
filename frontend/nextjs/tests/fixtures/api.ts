import type { Page } from "@playwright/test";

export const testStore = { id: 1, name: "Clucky Test", address: "Test street", status: "OPEN", phone: "0900000000", openTime: "08:00", closeTime: "22:00" };

export async function seedApi(page: Page) {
  await page.addInitScript(() => sessionStorage.setItem("clucky_location_prompt", "seen"));
  await page.route("**/api/auth/session", route => route.fulfill({ json: {
    userId: 1, role: route.request().headers()["x-clucky-client"] === "admin" ? "ADMIN" : "CUSTOMER",
    email: "test@example.com", fullName: "Test User",
  } }));
  await page.route("**/api/cart", route => route.fulfill({ json: { items: [], subtotal: 0, itemCount: 0 } }));
  await page.route("**/api/notifications/my?*", route => route.fulfill({ json: { content: [], page: 0, size: 20, totalElements: 0, totalPages: 0, unreadCount: 0 } }));
  await page.route("**/api/users/me", route => route.fulfill({ json: { fullName: "Test User", email: "test@example.com", phone: "0901234567" } }));
  await page.route("**/api/users/me/addresses", route => route.fulfill({ json: [] }));
  await page.route(/\/api\/stores(?:\?.*)?$/, route => route.fulfill({ json: [testStore] }));
  await page.route("**/api/catalog/**", route => route.fulfill({ json: [] }));
  await page.route("**/api/refund-requests**", route => route.fulfill({ json: [] }));
  await page.route(/\/api\/orders(?:\/my)?(?:\?.*)?$/, route => route.request().method() === "GET"
    ? route.fulfill({ json: { content: [], totalElements: 0, totalPages: 0 } }) : route.fallback());
  await page.route("**/api/orders/dashboard-summary**", route => route.fulfill({ json: {
    recentOrders: [], activeKitchenCount: 0, todayOrderCount: 0, todayCancelledCount: 0, openRefundRequestCount: 0,
  } }));
  await page.route("**/api/reports/dashboard**", route => route.fulfill({ json: {
    todayRevenue: 0, todayOrders: 0, pendingOrders: 0, totalRevenue: 0, totalOrders: 0,
    activeStores: 1, totalCustomers: 0, dailyStats: [], storeStats: [],
  } }));
  await page.route("**/api/reports/revenue**", route => route.fulfill({ json: {
    totalRevenue: 0, totalOrders: 0, totalCancelledOrders: 0, cancelledAmount: 0,
    totalDiscountAmount: 0, totalPointsAmount: 0, series: [],
  } }));
  await page.route("**/api/reports/items**", route => route.fulfill({ json: { items: [], total: 0 } }));
  await page.route("**/api/stores/*/inventory/alerts**", route => route.fulfill({ json: {
    totalItems: 0, lowStockCount: 0, outOfStockCount: 0, items: [],
  } }));
  await page.route("**/api/reviews/moderation/summary**", route => route.fulfill({ json: {
    totalReviews: 0, visibleCount: 0, hiddenCount: 0, deletedCount: 0, unrepliedVisibleCount: 0, averageRating: 0,
  } }));
  await page.route("**/api/loyalty/me?*", route => route.fulfill({ json: { points: { availablePoints: 0 } } }));
}
