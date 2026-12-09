package com.clucky.cartorderservice.cart;

import com.fasterxml.jackson.annotation.JsonAlias;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

@JsonIgnoreProperties(ignoreUnknown = true)
public class MergeCartRequest {
    @JsonAlias({"guestSessionId", "guest_session_id"})
    private String sessionId;

    public MergeCartRequest() {}

    public MergeCartRequest(String sessionId) {
        this.sessionId = sessionId;
    }

    public String getSessionId() { return sessionId; }
    public void setSessionId(String sessionId) { this.sessionId = sessionId; }
}
