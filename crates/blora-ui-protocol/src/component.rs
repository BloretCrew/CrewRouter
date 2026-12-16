// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! The component vocabulary a model may use to describe an interface.

use serde::{Deserialize, Serialize};

/// One display block inside a generated document.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UiComponent {
    /// A titled block of prose, optionally with a short bullet list.
    Card(CardBlock),
    /// Options evaluated against shared criteria.
    Comparison(ComparisonBlock),
    /// Tabular data.
    Table(TableBlock),
    /// A list of items with a checked state.
    Checklist(ChecklistBlock),
    /// A set of mutually exclusive options.
    Choice(ChoiceBlock),
    /// A set of fields the user can fill in.
    Form(FormBlock),
}

/// Stable identifier for a component kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComponentKind {
    Card,
    Comparison,
    Table,
    Checklist,
    Choice,
    Form,
}

impl UiComponent {
    /// The kind of this component.
    #[must_use]
    pub fn kind(&self) -> ComponentKind {
        match self {
            Self::Card(_) => ComponentKind::Card,
            Self::Comparison(_) => ComponentKind::Comparison,
            Self::Table(_) => ComponentKind::Table,
            Self::Checklist(_) => ComponentKind::Checklist,
            Self::Choice(_) => ComponentKind::Choice,
            Self::Form(_) => ComponentKind::Form,
        }
    }

    /// The title shown above the component, when it has one.
    #[must_use]
    pub fn title(&self) -> Option<&str> {
        match self {
            Self::Card(block) => Some(block.title.as_str()),
            Self::Comparison(block) => Some(block.title.as_str()),
            Self::Table(block) => Some(block.title.as_str()),
            Self::Checklist(block) => Some(block.title.as_str()),
            Self::Choice(block) => Some(block.title.as_str()),
            Self::Form(block) => Some(block.title.as_str()),
        }
    }
}

/// A titled prose block.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CardBlock {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<String>,
}

/// Options compared against shared criteria.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComparisonBlock {
    pub title: String,
    /// The compared options, in display order.
    pub columns: Vec<String>,
    /// One row per criterion.
    pub rows: Vec<ComparisonRow>,
}

/// A single criterion of a [`ComparisonBlock`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ComparisonRow {
    pub label: String,
    /// One value per column, in the same order as `columns`.
    pub values: Vec<String>,
}

/// Tabular data.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TableBlock {
    pub title: String,
    pub columns: Vec<String>,
    pub rows: Vec<TableRow>,
}

/// One row of a [`TableBlock`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TableRow {
    /// One cell per column, in the same order as `columns`.
    pub cells: Vec<String>,
}

/// A list of items with a checked state.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChecklistBlock {
    pub title: String,
    pub items: Vec<ChecklistItem>,
}

/// One checklist entry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChecklistItem {
    pub label: String,
    #[serde(default)]
    pub checked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// A set of mutually exclusive options.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChoiceBlock {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub options: Vec<ChoiceOption>,
}

/// One selectable option.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChoiceOption {
    /// Stable identifier chosen by the client.
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Marks the option the model recommends.
    #[serde(default)]
    pub recommended: bool,
}

/// A set of fields the user can fill in.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FormBlock {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub fields: Vec<FormField>,
}

/// The kind of control a form field renders.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FormFieldKind {
    Text,
    Select,
    Boolean,
}

/// One form field.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FormField {
    /// Stable identifier used as the answer key.
    pub id: String,
    pub label: String,
    pub kind: FormFieldKind,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    /// Choices for a `select` field.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
}
