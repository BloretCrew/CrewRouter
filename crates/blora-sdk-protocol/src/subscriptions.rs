// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Live session event subscription lifecycle for the stdio protocol.

use super::*;
use std::time::Duration;

pub(super) struct Subscription {
    pub(super) stop: Arc<std::sync::atomic::AtomicBool>,
}

impl Server {
    pub(super) fn session_subscribe(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let id = session_id(&params)?;
        let after = params
            .get("afterSequence")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let session = self.session_from(&json!({"sessionId": id.to_string()}))?;
        let stream = session.live_events_from(after);
        let initial_events = self
            .agent()?
            .runtime()
            .events_after(&id, after)
            .map_err(|error| sdk_error(error.into()))?;
        let subscription_id = format!("sub_{}", uuid::Uuid::now_v7().simple());
        let rpc = self.rpc.clone();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_thread = stop.clone();
        let subscribed_session = id.clone();
        let mut last_delivered = after;
        for event in initial_events {
            last_delivered = last_delivered.max(event.sequence);
            rpc.write(json!({
                "jsonrpc":"2.0", "method":"event", "params":{"event":event}
            }));
        }
        let thread_rpc = rpc.clone();
        let subscriptions = self.subscriptions.clone();
        self.subscriptions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(subscription_id.clone(), Subscription { stop: stop.clone() });
        let subscription_id_clone = subscription_id.clone();
        std::thread::spawn(move || {
            let mut stream = stream;
            while !stop_thread.load(std::sync::atomic::Ordering::SeqCst) {
                match stream.next_timeout(Duration::from_millis(200)) {
                    Ok(Some(event)) => {
                        last_delivered = last_delivered.max(event.sequence);
                        thread_rpc.write(json!({
                            "jsonrpc":"2.0", "method":"event", "params":{"event":event}
                        }));
                    }
                    Ok(None) => continue,
                    Err(_) => {
                        thread_rpc.write(json!({
                            "jsonrpc":"2.0", "method":"stream.lagged",
                            "params":{"sessionId":subscribed_session.to_string(),"lastDeliveredSequence":last_delivered,"latestSequence":last_delivered}
                        }));
                        break;
                    }
                }
            }
            subscriptions
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&subscription_id_clone);
        });
        Ok(json!({"subscriptionId":subscription_id,"sequence":self.next_sequence(&id)}))
    }

    pub(super) fn session_unsubscribe(
        &mut self,
        params: Value,
    ) -> std::result::Result<Value, Value> {
        let id = params
            .get("subscriptionId")
            .and_then(Value::as_str)
            .ok_or_else(|| rpc_error(-32001, "invalid_config", "subscriptionId is required"))?;
        let mut subscriptions = self
            .subscriptions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(subscription) = subscriptions.remove(id) {
            subscription
                .stop
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        Ok(json!({"unsubscribed":true}))
    }
}
