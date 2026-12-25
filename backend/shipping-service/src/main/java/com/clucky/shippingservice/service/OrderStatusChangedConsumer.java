package com.clucky.shippingservice.service;

import com.clucky.shippingservice.mapper.EventMapper;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.kafka.support.Acknowledgment;
import org.springframework.stereotype.Component;

@Component
public class OrderStatusChangedConsumer {
    private final EventMapper mapper;
    private final MockDeliveryEngine mockEngine;
    @Autowired
    private LiveDeliveryService liveService;
    @Value("${clucky.shipping.mock.enabled:false}")
    private boolean mockEnabled = false;

    public OrderStatusChangedConsumer(EventMapper mapper, MockDeliveryEngine mockEngine) {
        this.mapper = mapper;
        this.mockEngine = mockEngine;
    }

    @KafkaListener(topics = {"order.status-changed", "order.cancelled"},
            groupId = "${spring.kafka.consumer.group-id:shipping-service}")
    public void onOrderStatus(ConsumerRecord<String, String> record, Acknowledgment acknowledgment) {
        var event = mapper.fromJson(record.value(), record.topic());
        if (mockEnabled) {
            mockEngine.acceptOrderStatus(event);
        } else {
            liveService.acceptOrderStatus(event);
        }
        acknowledgment.acknowledge();
    }
}
