// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Outbound web access and document reading for the Work and Agent modes.
//!
//! - [`search`]: query a configured search backend (SearXNG, Brave, Tavily, Exa).
//! - [`fetch`]: download one page and turn HTML into readable text, refusing
//!   private and loopback addresses so the agent cannot probe the local network.
//! - [`read_document`]: extract text from PDF and Office files.
//!
//! Policy (whether the network may be used at all) is decided by the caller.

mod document;
mod fetch;
mod html;
mod search;
mod search_http;
mod search_routes;

pub use document::{DocumentKind, read_document};
pub use fetch::{FetchOptions, FetchedPage, fetch, fetch_checked};
pub use html::html_to_text;
pub use search::{
    SearchBackend, SearchConfig, SearchHit, format_hits, format_route_hits, search,
    search_keyless_checked, search_keyless_with_timeout, search_with_timeout,
};
pub use search_http::retryable_search_error;
pub use search_routes::{route_available, search_route, search_route_checked};
