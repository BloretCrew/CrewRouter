// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Model-facing input and its validation.
//!
//! A model describes one interface with a single component object. The
//! [`UiRequest`] type is what a tool call carries; [`UiRequest::validate`]
//! turns it into a [`crate::document::UiDocument`] or explains what is wrong.
//! Validation never repairs a document silently: a rejected request returns an
//! error the model can act on, and nothing is published to a client.

use serde::{Deserialize, Serialize};

use crate::component::UiComponent;
use crate::document::UiDocument;
use crate::limits::{
    MAX_CARD_BODY_CHARS, MAX_CHECKLIST_ITEMS, MAX_CHOICE_OPTIONS, MAX_COLUMN_COUNT, MAX_COMPONENTS,
    MAX_DOCUMENT_BYTES, MAX_FIELD_COUNT, MAX_FORM_OPTIONS, MAX_LABEL_CHARS, MAX_ROW_COUNT,
    MAX_TABLE_CELLS, MAX_TITLE_CHARS,
};

/// Protocol version published by this crate.
pub const DOCUMENT_VERSION: u32 = 1;

/// A model-authored interface description.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UiRequest {
    Card {
        title: String,
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        items: Vec<String>,
    },
    Comparison {
        title: String,
        columns: Vec<String>,
        rows: Vec<UiRow>,
    },
    Table {
        title: String,
        columns: Vec<String>,
        rows: Vec<UiRow>,
    },
    Checklist {
        title: String,
        items: Vec<UiChecklistItem>,
    },
    Choice {
        title: String,
        #[serde(default)]
        description: Option<String>,
        options: Vec<UiChoiceOption>,
    },
    Form {
        title: String,
        #[serde(default)]
        description: Option<String>,
        fields: Vec<UiFormField>,
    },
}

/// One row of a comparison or table.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiRow {
    pub label: String,
    /// One value per column.
    pub values: Vec<String>,
}

/// One checklist entry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiChecklistItem {
    pub label: String,
    #[serde(default)]
    pub checked: bool,
    #[serde(default)]
    pub description: Option<String>,
}

/// One selectable option.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiChoiceOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub recommended: bool,
}

/// One form field.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiFormField {
    pub id: String,
    pub label: String,
    /// `text`, `select`, or `boolean`.
    pub kind: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub options: Vec<String>,
}

/// Why a request could not be published.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UiValidationError {
    /// Human-readable reason, safe to show to the model.
    pub message: String,
}

impl std::fmt::Display for UiValidationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for UiValidationError {}

impl UiRequest {
    /// Validate the request and turn it into a document.
    ///
    /// `ui_id` is assigned by the caller so it stays trustworthy.
    pub fn validate(&self, ui_id: &str) -> Result<UiDocument, UiValidationError> {
        let component = self.to_component()?;
        validate_component(&component)?;
        let summary = plain_summary(&component);
        if summary.trim().is_empty() {
            return Err(UiValidationError {
                message: "the interface needs a summary that can stand in for it".to_owned(),
            });
        }
        let document = UiDocument::new(ui_id, summary, vec![component]);
        let encoded = serde_json::to_string(&document).map_err(|error| UiValidationError {
            message: format!("the interface could not be encoded: {error}"),
        })?;
        if encoded.len() > MAX_DOCUMENT_BYTES {
            return Err(UiValidationError {
                message: format!(
                    "the interface is {encoded} bytes, over the {MAX_DOCUMENT_BYTES} byte limit"
                ),
            });
        }
        Ok(document)
    }

    fn to_component(&self) -> Result<UiComponent, UiValidationError> {
        Ok(match self {
            UiRequest::Card { title, body, items } => {
                UiComponent::Card(crate::component::CardBlock {
                    title: title.clone(),
                    body: body.clone(),
                    items: items.clone(),
                })
            }
            UiRequest::Comparison {
                title,
                columns,
                rows,
            } => UiComponent::Comparison(crate::component::ComparisonBlock {
                title: title.clone(),
                columns: columns.clone(),
                rows: rows
                    .iter()
                    .map(|row| crate::component::ComparisonRow {
                        label: row.label.clone(),
                        values: row.values.clone(),
                    })
                    .collect(),
            }),
            UiRequest::Table {
                title,
                columns,
                rows,
            } => UiComponent::Table(crate::component::TableBlock {
                title: title.clone(),
                columns: columns.clone(),
                rows: rows
                    .iter()
                    .map(|row| crate::component::TableRow {
                        cells: row.values.clone(),
                    })
                    .collect(),
            }),
            UiRequest::Checklist { title, items } => {
                UiComponent::Checklist(crate::component::ChecklistBlock {
                    title: title.clone(),
                    items: items
                        .iter()
                        .map(|item| crate::component::ChecklistItem {
                            label: item.label.clone(),
                            checked: item.checked,
                            description: item.description.clone(),
                        })
                        .collect(),
                })
            }
            UiRequest::Choice {
                title,
                description,
                options,
            } => UiComponent::Choice(crate::component::ChoiceBlock {
                title: title.clone(),
                description: description.clone(),
                options: options
                    .iter()
                    .map(|option| crate::component::ChoiceOption {
                        id: option.id.clone(),
                        label: option.label.clone(),
                        description: option.description.clone(),
                        recommended: option.recommended,
                    })
                    .collect(),
            }),
            UiRequest::Form {
                title,
                description,
                fields,
            } => {
                let mut converted = Vec::with_capacity(fields.len());
                for field in fields {
                    let kind = match field.kind.as_str() {
                        "text" => crate::component::FormFieldKind::Text,
                        "select" => crate::component::FormFieldKind::Select,
                        "boolean" => crate::component::FormFieldKind::Boolean,
                        other => {
                            return Err(UiValidationError {
                                message: format!(
                                    "field {other:?} is not a known field kind; use text, select, or boolean"
                                ),
                            });
                        }
                    };
                    converted.push(crate::component::FormField {
                        id: field.id.clone(),
                        label: field.label.clone(),
                        kind,
                        required: field.required,
                        placeholder: None,
                        options: field.options.clone(),
                    });
                }
                UiComponent::Form(crate::component::FormBlock {
                    title: title.clone(),
                    description: description.clone(),
                    fields: converted,
                })
            }
        })
    }
}

fn validate_component(component: &UiComponent) -> Result<(), UiValidationError> {
    if component
        .title()
        .is_none_or(|title| title.trim().is_empty())
    {
        return Err(UiValidationError {
            message: "the interface needs a title".to_owned(),
        });
    }
    if let Some(title) = component.title() {
        check_len("title", title, MAX_TITLE_CHARS)?;
    }
    match component {
        UiComponent::Card(block) => {
            if let Some(body) = &block.body {
                check_len("card body", body, MAX_CARD_BODY_CHARS)?;
            }
            if block.items.len() > MAX_CHECKLIST_ITEMS {
                return Err(UiValidationError {
                    message: format!(
                        "the card has {} items, over the {MAX_CHECKLIST_ITEMS} item limit",
                        block.items.len()
                    ),
                });
            }
        }
        UiComponent::Comparison(block) => {
            check_columns(&block.columns)?;
            check_rows(block.rows.len())?;
            for row in &block.rows {
                if row.values.len() != block.columns.len() {
                    return Err(UiValidationError {
                        message: format!(
                            "row {:?} has {} values but there are {} columns",
                            row.label,
                            row.values.len(),
                            block.columns.len()
                        ),
                    });
                }
            }
        }
        UiComponent::Table(block) => {
            check_columns(&block.columns)?;
            check_rows(block.rows.len())?;
            for row in &block.rows {
                if row.cells.len() != block.columns.len() {
                    return Err(UiValidationError {
                        message: format!(
                            "a table row has {} cells but there are {} columns",
                            row.cells.len(),
                            block.columns.len()
                        ),
                    });
                }
                if row.cells.len() > MAX_TABLE_CELLS {
                    return Err(UiValidationError {
                        message: format!(
                            "a table row has {} cells, over the {MAX_TABLE_CELLS} cell limit",
                            row.cells.len()
                        ),
                    });
                }
            }
        }
        UiComponent::Checklist(block) => {
            if block.items.len() > MAX_CHECKLIST_ITEMS {
                return Err(UiValidationError {
                    message: format!(
                        "the checklist has {} items, over the {MAX_CHECKLIST_ITEMS} item limit",
                        block.items.len()
                    ),
                });
            }
        }
        UiComponent::Choice(block) => {
            if block.options.is_empty() || block.options.len() > MAX_CHOICE_OPTIONS {
                return Err(UiValidationError {
                    message: format!(
                        "a choice needs between 1 and {MAX_CHOICE_OPTIONS} options, got {}",
                        block.options.len()
                    ),
                });
            }
            let mut seen = Vec::new();
            for option in &block.options {
                if option.id.trim().is_empty() {
                    return Err(UiValidationError {
                        message: "every choice option needs an id".to_owned(),
                    });
                }
                if seen.contains(&option.id) {
                    return Err(UiValidationError {
                        message: format!("choice option id {:?} is used twice", option.id),
                    });
                }
                seen.push(option.id.clone());
                check_len("choice option label", &option.label, MAX_LABEL_CHARS)?;
            }
        }
        UiComponent::Form(block) => {
            if block.fields.is_empty() || block.fields.len() > MAX_FIELD_COUNT {
                return Err(UiValidationError {
                    message: format!(
                        "a form needs between 1 and {MAX_FIELD_COUNT} fields, got {}",
                        block.fields.len()
                    ),
                });
            }
            let mut seen = Vec::new();
            for field in &block.fields {
                if field.id.trim().is_empty() {
                    return Err(UiValidationError {
                        message: "every form field needs an id".to_owned(),
                    });
                }
                if seen.contains(&field.id) {
                    return Err(UiValidationError {
                        message: format!("form field id {:?} is used twice", field.id),
                    });
                }
                seen.push(field.id.clone());
                check_len("form field label", &field.label, MAX_LABEL_CHARS)?;
                if field.kind == crate::component::FormFieldKind::Select
                    && (field.options.is_empty() || field.options.len() > MAX_FORM_OPTIONS)
                {
                    return Err(UiValidationError {
                        message: format!(
                            "select field {:?} needs between 1 and {MAX_FORM_OPTIONS} options",
                            field.id
                        ),
                    });
                }
            }
        }
    }
    Ok(())
}

fn check_columns(columns: &[String]) -> Result<(), UiValidationError> {
    if columns.is_empty() || columns.len() > MAX_COLUMN_COUNT {
        return Err(UiValidationError {
            message: format!(
                "a table needs between 1 and {MAX_COLUMN_COUNT} columns, got {}",
                columns.len()
            ),
        });
    }
    for column in columns {
        check_len("column", column, MAX_LABEL_CHARS)?;
    }
    Ok(())
}

fn check_rows(rows: usize) -> Result<(), UiValidationError> {
    if rows > MAX_ROW_COUNT {
        return Err(UiValidationError {
            message: format!("a table has {rows} rows, over the {MAX_ROW_COUNT} row limit"),
        });
    }
    Ok(())
}

fn check_len(field: &str, value: &str, limit: usize) -> Result<(), UiValidationError> {
    if value.chars().count() > limit {
        return Err(UiValidationError {
            message: format!("the {field} is longer than {limit} characters",),
        });
    }
    Ok(())
}

/// A short line describing what the interface shows.
fn plain_summary(component: &UiComponent) -> String {
    match component {
        UiComponent::Card(block) => block
            .body
            .as_ref()
            .map(|body| body.trim().to_owned())
            .filter(|body| !body.is_empty())
            .unwrap_or_else(|| block.title.clone()),
        UiComponent::Comparison(block) => {
            format!("{}：比较 {}", block.title, block.columns.join("、"))
        }
        UiComponent::Table(block) => format!("{}：{} 行 {}", block.title, block.rows.len(), "表格"),
        UiComponent::Checklist(block) => {
            format!("{}：{} 项清单", block.title, block.items.len())
        }
        UiComponent::Choice(block) => {
            format!("{}：{} 个选项", block.title, block.options.len())
        }
        UiComponent::Form(block) => format!("{}：{} 个字段", block.title, block.fields.len()),
    }
}

/// Number of components a document may carry.
#[must_use]
pub fn max_components() -> usize {
    MAX_COMPONENTS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn comparison(columns: usize, rows: usize, values: usize) -> UiRequest {
        UiRequest::Comparison {
            title: "数据库取舍".to_owned(),
            columns: (0..columns).map(|index| format!("方案{index}")).collect(),
            rows: (0..rows)
                .map(|index| UiRow {
                    label: format!("标准{index}"),
                    values: (0..values).map(|value| format!("值{value}")).collect(),
                })
                .collect(),
        }
    }

    #[test]
    fn a_valid_comparison_becomes_a_document() {
        let document = comparison(2, 2, 2).validate("ui_1").unwrap();
        assert_eq!(document.ui_id, "ui_1");
        assert_eq!(document.version, DOCUMENT_VERSION);
        assert_eq!(document.revision, 1);
        assert_eq!(document.components.len(), 1);
        assert!(document.summary.contains("数据库取舍"));
    }

    #[test]
    fn rows_must_match_the_column_count() {
        let error = comparison(2, 1, 1).validate("ui_1").unwrap_err();
        assert!(error.message.contains("2 columns"), "{error}");
    }

    #[test]
    fn too_many_columns_are_rejected() {
        let error = comparison(9, 1, 9).validate("ui_1").unwrap_err();
        assert!(error.message.contains("8 columns"), "{error}");
    }

    #[test]
    fn too_many_rows_are_rejected() {
        let error = comparison(2, 51, 2).validate("ui_1").unwrap_err();
        assert!(error.message.contains("50 row limit"), "{error}");
    }

    #[test]
    fn a_missing_title_is_rejected() {
        let request = UiRequest::Card {
            title: "  ".to_owned(),
            body: None,
            items: Vec::new(),
        };
        let error = request.validate("ui_1").unwrap_err();
        assert!(error.message.contains("title"), "{error}");
    }

    #[test]
    fn duplicate_choice_ids_are_rejected() {
        let request = UiRequest::Choice {
            title: "选择".to_owned(),
            description: None,
            options: vec![
                UiChoiceOption {
                    id: "a".to_owned(),
                    label: "A".to_owned(),
                    description: None,
                    recommended: false,
                },
                UiChoiceOption {
                    id: "a".to_owned(),
                    label: "B".to_owned(),
                    description: None,
                    recommended: false,
                },
            ],
        };
        let error = request.validate("ui_1").unwrap_err();
        assert!(error.message.contains("used twice"), "{error}");
    }

    #[test]
    fn an_unknown_field_kind_is_rejected() {
        let request = UiRequest::Form {
            title: "配置".to_owned(),
            description: None,
            fields: vec![UiFormField {
                id: "name".to_owned(),
                label: "名称".to_owned(),
                kind: "slider".to_owned(),
                required: false,
                options: Vec::new(),
            }],
        };
        let error = request.validate("ui_1").unwrap_err();
        assert!(error.message.contains("slider"), "{error}");
    }

    #[test]
    fn an_oversized_document_is_rejected() {
        let request = UiRequest::Card {
            title: "大卡片".to_owned(),
            body: Some("x".repeat(MAX_CARD_BODY_CHARS + 1)),
            items: Vec::new(),
        };
        let error = request.validate("ui_1").unwrap_err();
        assert!(error.message.contains("4000 characters"), "{error}");
    }
}
