// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Size ceilings for a single generated document.
//!
//! The limits keep one model-authored document from crowding out the rest of
//! the transcript and keep every surface able to lay the document out without
//! unbounded scrolling.

/// Largest serialized document accepted from a model.
pub const MAX_DOCUMENT_BYTES: usize = 32 * 1024;

/// Largest number of components in one document.
pub const MAX_COMPONENTS: usize = 8;

/// Largest number of columns in a comparison or table.
pub const MAX_COLUMN_COUNT: usize = 8;

/// Largest number of rows in a comparison or table.
pub const MAX_ROW_COUNT: usize = 50;

/// Largest number of cells in one table row.
pub const MAX_TABLE_CELLS: usize = MAX_COLUMN_COUNT;

/// Largest number of options in one choice.
pub const MAX_CHOICE_OPTIONS: usize = 8;

/// Largest number of items in one checklist.
pub const MAX_CHECKLIST_ITEMS: usize = 50;

/// Largest number of fields in one form.
pub const MAX_FIELD_COUNT: usize = 12;

/// Largest number of options in one form field.
pub const MAX_FORM_OPTIONS: usize = MAX_CHOICE_OPTIONS;

/// Largest number of characters in a title.
pub const MAX_TITLE_CHARS: usize = 200;

/// Largest number of characters in a label or option label.
pub const MAX_LABEL_CHARS: usize = 200;

/// Largest number of characters in a card body.
pub const MAX_CARD_BODY_CHARS: usize = 4_000;
