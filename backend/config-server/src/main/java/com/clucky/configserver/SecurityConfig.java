package com.clucky.configserver;

import java.nio.charset.StandardCharsets;
import java.util.Locale;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration
@EnableWebSecurity
public class SecurityConfig {
    private static final Logger LOG = LoggerFactory.getLogger(SecurityConfig.class);

    @Bean
    SecurityFilterChain configSecurityFilterChain(
            HttpSecurity http,
            @Value("${clucky.security.config-server.username:}") String username,
            @Value("${clucky.security.config-server.password:}") String password) throws Exception {
        http.csrf(AbstractHttpConfigurer::disable)
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS));
        if (password == null || password.isBlank()) {
            LOG.warn("event=control_plane_auth_disabled service=config-server reason=CONFIG_SERVER_PASSWORD_UNSET");
            return http.authorizeHttpRequests(auth -> auth.anyRequest().permitAll()).build();
        }
        validateCredentials(username, password);
        return http.authorizeHttpRequests(auth -> auth
                        .requestMatchers("/actuator/health", "/actuator/health/**", "/actuator/info").permitAll()
                        .anyRequest().hasRole("SERVICE"))
                .httpBasic(Customizer.withDefaults())
                .build();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return new BCryptPasswordEncoder();
    }

    @Bean
    UserDetailsService configUserDetailsService(
            PasswordEncoder passwordEncoder,
            @Value("${clucky.security.config-server.username:}") String username,
            @Value("${clucky.security.config-server.password:}") String password) {
        if (password == null || password.isBlank()) {
            return new InMemoryUserDetailsManager();
        }
        validateCredentials(username, password);
        return new InMemoryUserDetailsManager(User.withUsername(username.trim())
                .password(passwordEncoder.encode(password))
                .roles("SERVICE")
                .build());
    }

    private static void validateCredentials(String username, String password) {
        if (username == null || username.isBlank()) {
            throw new IllegalStateException("CONFIG_SERVER_USERNAME is required when CONFIG_SERVER_PASSWORD is set");
        }
        String normalized = password.toLowerCase(Locale.ROOT);
        if (password.getBytes(StandardCharsets.UTF_8).length < 16
                || normalized.contains("change-me")
                || normalized.contains("replace-")
                || normalized.contains("example")
                || normalized.contains("placeholder")
                || normalized.contains("clucky-dev-secret")) {
            throw new IllegalStateException("CONFIG_SERVER_PASSWORD must be at least 16 UTF-8 bytes and not a placeholder");
        }
    }
}
