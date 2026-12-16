// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Shared JSON-RPC output and host-tool response correlation.

use std::collections::HashMap;
use std::io::{BufWriter, Write};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

pub(super) type HostResponse = std::result::Result<Value, Value>;
type PendingHostCalls = Arc<Mutex<HashMap<String, SyncSender<HostResponse>>>>;

#[derive(Clone)]
pub(super) struct RpcHost {
    writer: Arc<Mutex<BufWriter<std::io::Stdout>>>,
    pending: PendingHostCalls,
}

impl RpcHost {
    pub(super) fn new(writer: Arc<Mutex<BufWriter<std::io::Stdout>>>) -> Self {
        Self {
            writer,
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub(crate) fn unregister_host_call(&self, request_id: &str) {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(request_id);
    }

    pub(crate) fn register_host_call(&self, request_id: String, sender: SyncSender<HostResponse>) {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(request_id, sender);
    }

    pub(super) fn take_host_call(&self, request_id: &str) -> Option<SyncSender<HostResponse>> {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(request_id)
    }

    pub(super) fn write(&self, value: Value) {
        let mut writer = self
            .writer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = serde_json::to_writer(&mut *writer, &value);
        let _ = writer.write_all(b"\n");
        let _ = writer.flush();
    }

    pub(crate) fn cancel_host_tool(&self, request_id: &str, reason: &str) {
        self.unregister_host_call(request_id);
        self.write(json!({
            "jsonrpc":"2.0",
            "method":"host_tool.cancelled",
            "params":{"callId":request_id,"reason":reason},
        }));
    }
}
