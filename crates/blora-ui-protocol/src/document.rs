// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! The runtime document and its plain-text fallback.

use serde::{Deserialize, Serialize};

use crate::component::UiComponent;

/// A validated, server-identified document ready to be shown to a user.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiDocument {
    /// Server-assigned identifier, stable across replays.
    pub ui_id: String,
    /// Protocol version of this document.
    pub version: u32,
    /// Revision counter, incremented when the document changes.
    pub revision: u64,
    /// Summary shown to clients that cannot render the document.
    pub summary: String,
    /// The components, in display order.
    pub components: Vec<UiComponent>,
}

impl UiDocument {
    /// Build a document from validated parts.
    #[must_use]
    pub fn new(
        ui_id: impl Into<String>,
        summary: impl Into<String>,
        components: Vec<UiComponent>,
    ) -> Self {
        Self {
            ui_id: ui_id.into(),
            version: crate::request::DOCUMENT_VERSION,
            revision: 1,
            summary: summary.into(),
            components,
        }
    }
}

/// Render a document as plain text.
///
/// The result is the fallback every surface shows when it cannot render the
/// components themselves, and the text the model is told to keep consistent
/// with what it displayed.
#[must_use]
pub fn plain_text(document: &UiDocument) -> String {
    let mut lines = Vec::new();
    for component in &document.components {
        component_lines(component, &mut lines);
    }
    lines.join("\n")
}

fn component_lines(component: &UiComponent, lines: &mut Vec<String>) {
    match component {
        UiComponent::Card(block) => {
            lines.push(block.title.clone());
            if let Some(body) = &block.body {
                if !body.trim().is_empty() {
                    lines.push(body.clone());
                }
            }
            for item in &block.items {
                lines.push(format!("- {item}"));
            }
        }
        UiComponent::Comparison(block) => {
            lines.push(block.title.clone());
            lines.push(format!("| | {} |", block.columns.join(" | ")));
            lines.push(format!(
                "| --- | {} |",
                block
                    .columns
                    .iter()
                    .map(|_| "---")
                    .collect::<Vec<_>>()
                    .join(" | ")
            ));
            for row in &block.rows {
                lines.push(format!(
                    "| {} | {} |",
                    escape_cell(&row.label),
                    row.values
                        .iter()
                        .map(|value| escape_cell(value))
                        .collect::<Vec<_>>()
                        .join(" | ")
                ));
            }
        }
        UiComponent::Table(block) => {
            lines.push(block.title.clone());
            lines.push(format!("| {} |", block.columns.join(" | ")));
            lines.push(format!(
                "| {} |",
                block
                    .columns
                    .iter()
                    .map(|_| "---")
                    .collect::<Vec<_>>()
                    .join(" | ")
            ));
            for row in &block.rows {
                lines.push(format!(
                    "| {} |",
                    row.cells
                        .iter()
                        .map(|cell| escape_cell(cell))
                        .collect::<Vec<_>>()
                        .join(" | ")
                ));
            }
        }
        UiComponent::Checklist(block) => {
            lines.push(block.title.clone());
            for item in &block.items {
                lines.push(format!(
                    "- [{}] {}{}",
                    if item.checked { "x" } else { " " },
                    item.label,
                    item.description
                        .as_ref()
                        .filter(|text| !text.trim().is_empty())
                        .map(|text| format!(" — {text}"))
                        .unwrap_or_default()
                ));
            }
        }
        UiComponent::Choice(block) => {
            lines.push(block.title.clone());
            if let Some(description) = &block.description {
                if !description.trim().is_empty() {
                    lines.push(description.clone());
                }
            }
            for option in &block.options {
                lines.push(format!(
                    "- {}{}{}",
                    option.label,
                    if option.recommended { " (推荐)" } else { "" },
                    option
                        .description
                        .as_ref()
                        .filter(|text| !text.trim().is_empty())
                        .map(|text| format!(" — {text}"))
                        .unwrap_or_default()
                ));
            }
        }
        UiComponent::Form(block) => {
            lines.push(block.title.clone());
            if let Some(description) = &block.description {
                if !description.trim().is_empty() {
                    lines.push(description.clone());
                }
            }
            for field in &block.fields {
                let kind = match field.kind {
                    crate::component::FormFieldKind::Text => "文本",
                    crate::component::FormFieldKind::Select => "单选",
                    crate::component::FormFieldKind::Boolean => "是/否",
                };
                lines.push(format!(
                    "- {}{}（{kind}）",
                    field.label,
                    if field.required { " *" } else { "" }
                ));
            }
        }
    }
}

fn escape_cell(value: &str) -> String {
    value.replace('|', "\\|").replace('\n', " ")
}
