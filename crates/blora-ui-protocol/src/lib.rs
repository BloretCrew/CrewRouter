// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Component model shared by every Blora surface.
//!
//! The protocol is data only: it describes what a generated interface shows,
//! never what it may do. Clients render the components they know and fall back
//! to [`crate::document::plain_text`] for anything else. Model-authored
//! payloads are validated by [`crate::request::UiRequest`] before they reach a
//! client, so an unknown or oversized document never reaches a renderer.

pub mod component;
pub mod document;
pub mod limits;
pub mod request;

pub use component::{
    CardBlock, ChecklistBlock, ChecklistItem, ChoiceBlock, ChoiceOption, ComparisonBlock,
    ComparisonRow, ComponentKind, FormBlock, FormField, FormFieldKind, TableBlock, TableRow,
    UiComponent,
};
pub use document::{UiDocument, plain_text};
pub use limits::{
    MAX_CARD_BODY_CHARS, MAX_CHECKLIST_ITEMS, MAX_CHOICE_OPTIONS, MAX_COLUMN_COUNT, MAX_COMPONENTS,
    MAX_DOCUMENT_BYTES, MAX_FIELD_COUNT, MAX_FORM_OPTIONS, MAX_LABEL_CHARS, MAX_ROW_COUNT,
    MAX_TABLE_CELLS, MAX_TITLE_CHARS,
};
pub use request::{UiRequest, UiValidationError};
