// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CrewAuthMode {
    Choose,
    OAuthDevice,
    ApiKey,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AddProviderStep {
    Catalog,
    CustomId,
    CustomBase,
    ApiKey,
    Review,
}

#[derive(Clone, Debug)]
pub struct AddProviderDialog {
    pub step: AddProviderStep,
    pub catalog: Vec<blora_catalog::CatalogEntry>,
    pub selected: usize,
    pub filter: String,
    pub custom_id: String,
    pub custom_base: String,
    pub api_key: String,
    pub auth_mode: CrewAuthMode,
    pub cancel_token: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    pub device_code: Option<blora_crewrouter::DeviceCode>,
    pub oauth_waiting: bool,
    pub format: blora_catalog::MessageFormat,
    pub preview_models: Vec<blora_catalog::CatalogModel>,
    pub resolved_base: String,
    pub error: Option<String>,
    pub loading: bool,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl AddProviderDialog {
    pub fn move_catalog_selection(&mut self, down: bool) {
        let max = self.catalog_len().saturating_sub(1);
        self.selected = if down {
            self.selected.saturating_add(1).min(max)
        } else {
            self.selected.saturating_sub(1)
        };
    }

    pub fn select_catalog_row(&mut self, row: usize) {
        self.selected = row.min(self.catalog_len().saturating_sub(1));
    }

    pub fn append_catalog_filter(&mut self, character: char) {
        self.filter.push(character);
        self.clamp_catalog_selected();
    }

    pub fn backspace_catalog_filter(&mut self) {
        self.filter.pop();
        self.clamp_catalog_selected();
    }

    #[must_use]
    pub fn is_custom(&self) -> bool {
        self.selected == 0
    }

    #[must_use]
    pub fn filtered_catalog(&self) -> Vec<&blora_catalog::CatalogEntry> {
        let query = self.filter.trim().to_ascii_lowercase();
        self.catalog
            .iter()
            .filter(|entry| {
                if query.is_empty() {
                    return true;
                }
                entry.id.to_ascii_lowercase().contains(&query)
                    || entry.name.to_ascii_lowercase().contains(&query)
                    || entry
                        .api
                        .as_deref()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .contains(&query)
            })
            .collect()
    }

    #[must_use]
    pub fn catalog_entry(&self) -> Option<&blora_catalog::CatalogEntry> {
        if self.is_custom() {
            None
        } else {
            self.filtered_catalog()
                .into_iter()
                .nth(self.selected.saturating_sub(1))
        }
    }

    #[must_use]
    pub fn catalog_len(&self) -> usize {
        self.filtered_catalog().len().saturating_add(1)
    }

    pub fn clamp_catalog_selected(&mut self) {
        let max = self.catalog_len().saturating_sub(1);
        if self.selected > max {
            self.selected = max;
        }
    }

    #[must_use]
    pub fn needs_base_step(&self) -> bool {
        self.is_custom()
            || self
                .catalog_entry()
                .is_some_and(|entry| entry.api.as_ref().is_none_or(|api| api.trim().is_empty()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dialog() -> AddProviderDialog {
        AddProviderDialog {
            step: AddProviderStep::Catalog,
            catalog: ["alpha", "beta"]
                .into_iter()
                .map(|id| blora_catalog::CatalogEntry {
                    id: id.to_owned(),
                    name: id.to_owned(),
                    api: Some("https://example.invalid".to_owned()),
                    env: Vec::new(),
                    npm: None,
                    models: Vec::new(),
                })
                .collect(),
            selected: 0,
            filter: String::new(),
            custom_id: String::new(),
            custom_base: String::new(),
            api_key: String::new(),
            auth_mode: CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: Vec::new(),
            resolved_base: String::new(),
            error: None,
            loading: false,
            fullscreen: false,
            minimized: false,
        }
    }

    #[test]
    fn catalog_navigation_and_filter_edits_keep_selection_in_range() {
        let mut dialog = dialog();
        dialog.move_catalog_selection(false);
        assert_eq!(dialog.selected, 0);
        dialog.move_catalog_selection(true);
        dialog.move_catalog_selection(true);
        dialog.move_catalog_selection(true);
        assert_eq!(dialog.selected, 2);

        for character in "alpha".chars() {
            dialog.append_catalog_filter(character);
        }
        assert_eq!(dialog.selected, 1);
        for _ in 0.."alpha".len() {
            dialog.backspace_catalog_filter();
        }
        assert_eq!(dialog.selected, 1);
    }
}
