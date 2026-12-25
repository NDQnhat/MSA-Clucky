package com.clucky.shippingservice.config;

import com.clucky.shippingservice.service.LiveLocationService;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.listener.PatternTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;

@Configuration(proxyBeanMethods = false)
public class RedisPubSubConfig {
    @Bean
    RedisMessageListenerContainer shippingLocationListenerContainer(
            RedisConnectionFactory connectionFactory,
            LiveLocationService liveLocationService) {
        RedisMessageListenerContainer container = new RedisMessageListenerContainer();
        container.setConnectionFactory(connectionFactory);
        container.addMessageListener(
                (message, pattern) -> liveLocationService.onRedisMessage(message.getChannel(), message.getBody()),
                new PatternTopic("shipping:track:*"));
        return container;
    }
}
