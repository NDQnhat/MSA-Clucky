package com.clucky.cartorderservice.cart;

import com.clucky.cartorderservice.config.CurrentActor;
import com.clucky.cartorderservice.config.LocaleResolverHelper;
import com.clucky.cartorderservice.config.RedisConfig;
import com.clucky.cartorderservice.dto.Role;
import com.clucky.cartorderservice.exception.ApiException;
import com.clucky.cartorderservice.exception.ErrorCode;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.web.bind.annotation.*;

import java.time.Duration;
import java.util.UUID;

@RestController
@RequestMapping("/api/cart")
public class CartController {

    private final CartService cartService;

    public CartController(CartService cartService) {
        this.cartService = cartService;
    }

    private record CartContext(String cartKey, Duration ttl, boolean isCustomer, Long userId, String guestSessionId) {}

    private CartContext resolveContext(HttpServletRequest request, HttpServletResponse response) {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        if (auth instanceof JwtAuthenticationToken jwtToken && jwtToken.isAuthenticated()) {
            CurrentActor actor = CurrentActor.require();
            if (actor.role() != Role.CUSTOMER) {
                throw new ApiException(ErrorCode.FORBIDDEN);
            }
            Long userId = actor.userId();
            String cartKey = RedisConfig.key("cart", userId.toString());
            return new CartContext(cartKey, CartService.CUSTOMER_CART_TTL, true, userId, null);
        }

        // Guest session resolution
        String sessionId = request.getHeader("X-Guest-Session-Id");
        if (sessionId == null || sessionId.isBlank()) {
            Cookie[] cookies = request.getCookies();
            if (cookies != null) {
                for (Cookie c : cookies) {
                    if ("clucky_guest_session".equals(c.getName()) && c.getValue() != null && !c.getValue().isBlank()) {
                        sessionId = c.getValue();
                        break;
                    }
                }
            }
        }
        if (sessionId == null || sessionId.isBlank()) {
            var httpSession = request.getSession(false);
            if (httpSession != null) {
                sessionId = httpSession.getId();
            }
        }
        if (sessionId == null || sessionId.isBlank()) {
            sessionId = UUID.randomUUID().toString();
        }

        if (sessionId.length() > 255 || sessionId.chars().anyMatch(Character::isISOControl)) {
            sessionId = UUID.randomUUID().toString();
        }

        if (response != null) {
            response.setHeader("X-Guest-Session-Id", sessionId);
        }
        String cartKey = RedisConfig.key("cart:guest", sessionId);
        return new CartContext(cartKey, CartService.GUEST_CART_TTL, false, null, sessionId);
    }

    @GetMapping
    public ResponseEntity<CartDto> getCart(
            @RequestParam(name = "lang", required = false) String lang,
            HttpServletRequest request,
            HttpServletResponse response) {
        CartContext ctx = resolveContext(request, response);
        String resolvedLang = LocaleResolverHelper.resolve(lang, request.getHeader("Accept-Language"));
        CartDto cart = cartService.localizeCart(cartService.getCart(ctx.cartKey()), resolvedLang);
        return ResponseEntity.ok(cart);
    }

    @PostMapping("/items")
    public ResponseEntity<CartDto> addItem(
            @Valid @RequestBody CartItemDto item,
            @RequestParam(name = "lang", required = false) String lang,
            HttpServletRequest request,
            HttpServletResponse response) {
        CartContext ctx = resolveContext(request, response);
        String resolvedLang = LocaleResolverHelper.resolve(lang, request.getHeader("Accept-Language"));
        CartDto cart = cartService.localizeCart(cartService.addItem(ctx.cartKey(), item, ctx.ttl()), resolvedLang);
        return ResponseEntity.ok(cart);
    }

    @PutMapping("/items/{itemKey}")
    public ResponseEntity<CartDto> updateItem(
            @PathVariable("itemKey") String itemKey,
            @Valid @RequestBody UpdateCartItemRequest updateRequest,
            @RequestParam(name = "lang", required = false) String lang,
            HttpServletRequest request,
            HttpServletResponse response) {
        CartContext ctx = resolveContext(request, response);
        String resolvedLang = LocaleResolverHelper.resolve(lang, request.getHeader("Accept-Language"));
        CartDto cart = cartService.localizeCart(cartService.updateItem(ctx.cartKey(), itemKey, updateRequest, ctx.ttl()), resolvedLang);
        return ResponseEntity.ok(cart);
    }

    @DeleteMapping("/items/{itemKey}")
    public ResponseEntity<CartDto> removeItem(
            @PathVariable("itemKey") String itemKey,
            @RequestParam(name = "lang", required = false) String lang,
            HttpServletRequest request,
            HttpServletResponse response) {
        CartContext ctx = resolveContext(request, response);
        String resolvedLang = LocaleResolverHelper.resolve(lang, request.getHeader("Accept-Language"));
        CartDto cart = cartService.localizeCart(cartService.removeItem(ctx.cartKey(), itemKey), resolvedLang);
        return ResponseEntity.ok(cart);
    }

    @DeleteMapping
    public ResponseEntity<CartDto> clearCart(HttpServletRequest request, HttpServletResponse response) {
        CartContext ctx = resolveContext(request, response);
        CartDto cart = cartService.clearCart(ctx.cartKey());
        return ResponseEntity.ok(cart);
    }

    @PostMapping("/merge")
    public ResponseEntity<CartDto> mergeCart(
            @RequestHeader(value = "X-Guest-Session-Id", required = false) String guestSessionHeader,
            @RequestBody(required = false) MergeCartRequest mergeRequest,
            @RequestParam(name = "lang", required = false) String lang,
            HttpServletRequest request) {
        CurrentActor actor = CurrentActor.require();
        if (actor.role() != Role.CUSTOMER) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        Long userId = actor.userId();

        String guestSessionId = null;
        if (mergeRequest != null && mergeRequest.getSessionId() != null && !mergeRequest.getSessionId().isBlank()) {
            guestSessionId = mergeRequest.getSessionId().trim();
        } else if (guestSessionHeader != null && !guestSessionHeader.isBlank()) {
            guestSessionId = guestSessionHeader.trim();
        } else {
            if (request.getCookies() != null) {
                for (jakarta.servlet.http.Cookie cookie : request.getCookies()) {
                    if ("clucky_guest_session".equals(cookie.getName()) && cookie.getValue() != null && !cookie.getValue().isBlank()) {
                        guestSessionId = cookie.getValue().trim();
                        break;
                    }
                }
            }
            if (guestSessionId == null) {
                var session = request.getSession(false);
                if (session != null) {
                    guestSessionId = session.getId();
                }
            }
        }

        String resolvedLang = LocaleResolverHelper.resolve(lang, request.getHeader("Accept-Language"));
        CartDto cart = cartService.localizeCart(cartService.mergeCart(guestSessionId, userId), resolvedLang);
        return ResponseEntity.ok(cart);
    }
}
