// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider/model selection state and CrewRouter model filtering.

#[derive(Clone, Debug)]
pub struct ProviderOption {
    pub id: String,
    pub display: String,
    pub hint: String,
    pub available: bool,
    pub models: Vec<ModelOption>,
}

#[derive(Clone, Debug)]
pub struct ModelOption {
    pub id: String,
    pub display: String,
    pub hint: String,
    pub selectable: bool,
    pub team_id: Option<String>,
    pub provider_id: Option<String>,
    pub price_hint: String,
    pub performance_hint: String,
    pub description: String,
    pub starred: bool,
    pub model: Option<blora_crewrouter::CrewModel>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderPane {
    Providers,
    Models,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CrewNav {
    Teams,
    Providers,
    Models,
}

#[derive(Clone, Debug)]
pub struct RoutingConfirmation {
    pub model_id: String,
    pub queue: Vec<String>,
    pub key_name: String,
    pub key_id: String,
    pub harness: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ProviderDialog {
    pub options: Vec<ProviderOption>,
    pub crew_library: Option<blora_crewrouter::ModelLibrary>,
    pub crew_team_selected: usize,
    pub crew_provider_selected: usize,
    pub crew_model_selected: usize,
    pub crew_nav: CrewNav,
    pub crew_filter: String,
    pub selected: usize,
    pub search: String,
    pub search_cursor: usize,
    pub loading: bool,
    pub error: Option<String>,
    pub pane: ProviderPane,
    pub model_selected: usize,
    pub confirmation: Option<RoutingConfirmation>,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl ProviderDialog {
    pub fn filter_crew_models(&mut self, character: char) {
        self.crew_filter.push(character);
        self.crew_model_selected = 0;
        self.error = None;
    }

    pub fn backspace_crew_filter(&mut self) {
        self.crew_filter.pop();
        self.crew_model_selected = 0;
        self.error = None;
    }

    pub fn clear_crew_filter(&mut self) {
        self.crew_filter.clear();
        self.crew_model_selected = 0;
        self.error = None;
    }

    pub fn show_providers(&mut self) {
        self.pane = ProviderPane::Providers;
    }

    pub fn show_models(&mut self) {
        if self.is_add() || self.current_models().is_empty() {
            return;
        }
        self.pane = ProviderPane::Models;
    }

    pub fn set_models_pane(&mut self) {
        self.pane = ProviderPane::Models;
    }

    pub fn select_crew_model_for_routing(&mut self) -> bool {
        let Some(model) = self.filtered_crew_models().nth(self.crew_model_selected) else {
            return false;
        };
        if !model.provider_enabled || model.is_hidden {
            return false;
        }
        self.model_selected = self.crew_model_selected;
        self.pane = ProviderPane::Models;
        true
    }

    pub fn select_provider(&mut self, index: usize) -> bool {
        let Some(_) = self.options.get(index) else {
            return false;
        };
        self.selected = index;
        self.model_selected = 0;
        self.confirmation = None;
        self.error = None;
        if self.is_crewrouter() {
            self.crew_nav = CrewNav::Teams;
            self.crew_filter.clear();
        } else {
            self.pane = ProviderPane::Providers;
        }
        true
    }

    pub fn select_model(&mut self, index: usize) -> bool {
        let Some(_) = self.current_models().get(index) else {
            return false;
        };
        self.model_selected = index;
        self.pane = ProviderPane::Models;
        self.confirmation = None;
        true
    }

    pub fn select_crew_team(&mut self, index: usize) -> bool {
        if self
            .crew_library
            .as_ref()
            .and_then(|library| library.teams.get(index))
            .is_none()
        {
            return false;
        }
        self.crew_team_selected = index;
        self.crew_provider_selected = 0;
        self.crew_model_selected = 0;
        self.crew_nav = CrewNav::Teams;
        self.error = None;
        true
    }

    pub fn select_crew_provider(&mut self, index: usize) -> bool {
        if self
            .crew_library
            .as_ref()
            .and_then(|library| library.teams.get(self.crew_team_selected))
            .and_then(|team| team.providers.get(index))
            .is_none()
        {
            return false;
        }
        self.crew_provider_selected = index;
        self.crew_model_selected = 0;
        self.crew_filter.clear();
        self.crew_nav = CrewNav::Providers;
        self.error = None;
        true
    }

    pub fn select_crew_model(&mut self, index: usize) -> bool {
        if self.filtered_crew_models().nth(index).is_none() {
            return false;
        }
        self.crew_model_selected = index;
        self.crew_nav = CrewNav::Models;
        self.error = None;
        true
    }

    pub fn is_crewrouter(&self) -> bool {
        self.current()
            .is_some_and(|option| option.id == "crewrouter")
    }

    pub fn move_crew_selection(&mut self, down: bool) {
        self.error = None;
        match (self.crew_nav, down) {
            (CrewNav::Teams, false) => {
                let maximum = self
                    .crew_library
                    .as_ref()
                    .map_or(0, |library| library.teams.len().saturating_sub(1));
                self.crew_team_selected = self.crew_team_selected.min(maximum).saturating_sub(1);
            }
            (CrewNav::Providers, false) => {
                let maximum = self
                    .crew_library
                    .as_ref()
                    .and_then(|library| library.teams.get(self.crew_team_selected))
                    .map_or(0, |team| team.providers.len().saturating_sub(1));
                self.crew_provider_selected =
                    self.crew_provider_selected.min(maximum).saturating_sub(1);
            }
            (CrewNav::Models, false) => {
                let maximum = self.filtered_crew_models().count().saturating_sub(1);
                self.crew_model_selected = self.crew_model_selected.min(maximum).saturating_sub(1);
            }
            (CrewNav::Teams, true) => {
                let maximum = self
                    .crew_library
                    .as_ref()
                    .map_or(0, |library| library.teams.len().saturating_sub(1));
                self.crew_team_selected = self.crew_team_selected.saturating_add(1).min(maximum);
            }
            (CrewNav::Providers, true) => {
                let maximum = self
                    .crew_library
                    .as_ref()
                    .and_then(|library| library.teams.get(self.crew_team_selected))
                    .map_or(0, |team| team.providers.len().saturating_sub(1));
                self.crew_provider_selected =
                    self.crew_provider_selected.saturating_add(1).min(maximum);
            }
            (CrewNav::Models, true) => {
                let maximum = self.filtered_crew_models().count().saturating_sub(1);
                self.crew_model_selected = self.crew_model_selected.saturating_add(1).min(maximum);
            }
        }
    }

    pub fn move_selection(&mut self, down: bool) {
        match self.pane {
            ProviderPane::Providers => {
                let maximum = self.options.len().saturating_sub(1);
                self.selected = if down {
                    self.selected.saturating_add(1).min(maximum)
                } else {
                    self.selected.saturating_sub(1)
                };
                self.model_selected = 0;
            }
            ProviderPane::Models => {
                let maximum = self.current_models().len().saturating_sub(1);
                self.model_selected = if down {
                    self.model_selected.saturating_add(1).min(maximum)
                } else {
                    self.model_selected.saturating_sub(1)
                };
            }
        }
    }

    #[must_use]
    pub fn current(&self) -> Option<&ProviderOption> {
        self.options.get(self.selected)
    }

    #[must_use]
    pub fn is_add(&self) -> bool {
        self.current()
            .is_some_and(|option| option.id == blora_catalog::ADD_PROVIDER_ID)
    }

    pub(crate) fn filtered_crew_models(
        &self,
    ) -> impl Iterator<Item = &blora_crewrouter::CrewModel> {
        let models = self
            .crew_library
            .as_ref()
            .and_then(|library| library.teams.get(self.crew_team_selected))
            .and_then(|team| team.providers.get(self.crew_provider_selected))
            .map_or(&[][..], |provider| provider.models.as_slice());
        filter_crew_models(models, &self.crew_filter)
    }

    #[must_use]
    pub fn current_models(&self) -> &[ModelOption] {
        self.current()
            .map(|option| option.models.as_slice())
            .unwrap_or(&[])
    }
}

fn filter_crew_models<'a>(
    models: &'a [blora_crewrouter::CrewModel],
    query: &str,
) -> impl Iterator<Item = &'a blora_crewrouter::CrewModel> {
    let query = query.trim().to_lowercase();
    models.iter().filter(move |model| {
        query.is_empty()
            || [&model.model_id, &model.name, &model.alias, &model.series]
                .iter()
                .any(|field| field.to_lowercase().contains(&query))
    })
}

#[cfg(test)]
mod tests {
    use super::{
        CrewNav, ModelOption, ProviderDialog, ProviderOption, ProviderPane, filter_crew_models,
    };

    fn option(id: &str, model_count: usize) -> ProviderOption {
        ProviderOption {
            id: id.to_owned(),
            display: id.to_owned(),
            hint: String::new(),
            available: true,
            models: (0..model_count)
                .map(|index| ModelOption {
                    id: format!("model-{index}"),
                    display: format!("Model {index}"),
                    hint: String::new(),
                    selectable: true,
                    team_id: None,
                    provider_id: None,
                    price_hint: String::new(),
                    performance_hint: String::new(),
                    description: String::new(),
                    starred: false,
                    model: None,
                })
                .collect(),
        }
    }

    fn dialog(pane: ProviderPane) -> ProviderDialog {
        ProviderDialog {
            options: vec![option("provider", 2)],
            crew_library: None,
            crew_team_selected: 0,
            crew_provider_selected: 0,
            crew_model_selected: 0,
            crew_nav: CrewNav::Providers,
            crew_filter: String::new(),
            selected: 0,
            search: String::new(),
            search_cursor: 0,
            loading: false,
            error: None,
            pane,
            model_selected: 0,
            confirmation: None,
            fullscreen: false,
            minimized: false,
        }
    }

    #[test]
    fn navigation_clamps_and_resets_model_selection_only_on_provider_pane() {
        let mut dialog = dialog(ProviderPane::Providers);
        dialog.selected = usize::MAX;
        dialog.model_selected = 1;
        dialog.move_selection(true);
        assert_eq!(dialog.selected, 0);
        assert_eq!(dialog.model_selected, 0);
        dialog.options.push(option("second", 0));
        dialog.move_selection(true);
        assert_eq!(dialog.selected, 1);
        dialog.move_selection(true);
        assert_eq!(dialog.selected, 1);

        dialog.selected = 0;
        dialog.pane = ProviderPane::Models;
        dialog.model_selected = usize::MAX;
        dialog.move_selection(true);
        assert_eq!(dialog.model_selected, 1);
        dialog.move_selection(true);
        assert_eq!(dialog.model_selected, 1);
        dialog.move_selection(false);
        assert_eq!(dialog.model_selected, 0);

        dialog.options.clear();
        dialog.selected = usize::MAX;
        dialog.move_selection(true);
        assert_eq!(dialog.model_selected, 0);
    }

    #[test]
    fn pointer_selection_updates_provider_and_model_state_atomically() {
        let mut dialog = dialog(ProviderPane::Models);
        dialog.options.push(option("second", 2));
        dialog.selected = 0;
        dialog.model_selected = 1;
        dialog.confirmation = Some(super::RoutingConfirmation {
            model_id: "model".to_owned(),
            queue: Vec::new(),
            key_name: "key".to_owned(),
            key_id: "id".to_owned(),
            harness: None,
        });
        assert!(dialog.select_provider(1));
        assert_eq!(dialog.selected, 1);
        assert_eq!(dialog.model_selected, 0);
        assert_eq!(dialog.pane, ProviderPane::Providers);
        assert!(dialog.confirmation.is_none());
        assert!(dialog.select_model(1));
        assert_eq!(dialog.model_selected, 1);
        assert_eq!(dialog.pane, ProviderPane::Models);
        assert!(!dialog.select_model(usize::MAX));
        assert!(!dialog.select_provider(usize::MAX));
        assert_eq!(dialog.selected, 1);
        assert_eq!(dialog.model_selected, 1);
    }

    #[test]
    fn crew_row_selection_resets_dependent_indices_and_rejects_invalid_rows() {
        let mut dialog = dialog(ProviderPane::Providers);
        dialog.options[0].id = "crewrouter".to_owned();
        dialog.crew_library = Some(
            serde_json::from_value(serde_json::json!({
                "teams": [{"id":"team","name":"Team","description":"","is_personal":false,"is_default":false,"providers":[
                    {"id":"first","name":"First","notes":"","enabled":true,"hidden":false,"model_count":2,"visible_model_count":2,"tags":[],"models":[{"id":"m1"},{"id":"m2"}],"models_loaded":true},
                    {"id":"second","name":"Second","notes":"","enabled":true,"hidden":false,"model_count":1,"visible_model_count":1,"tags":[],"models":[{"id":"m3"}],"models_loaded":true}
                ]}],
                "starred_models": [], "total_models": 3
            }))
            .unwrap(),
        );
        dialog.crew_team_selected = 0;
        dialog.crew_provider_selected = 1;
        dialog.crew_model_selected = 2;
        assert!(dialog.select_crew_provider(0));
        assert_eq!(dialog.crew_provider_selected, 0);
        assert_eq!(dialog.crew_model_selected, 0);
        assert_eq!(dialog.crew_nav, CrewNav::Providers);
        assert!(dialog.select_crew_model(1));
        assert_eq!(dialog.crew_model_selected, 1);
        assert_eq!(dialog.crew_nav, CrewNav::Models);
        assert!(!dialog.select_crew_model(usize::MAX));
        assert_eq!(dialog.crew_model_selected, 1);
        assert!(dialog.select_crew_team(0));
        assert_eq!(dialog.crew_provider_selected, 0);
        assert_eq!(dialog.crew_model_selected, 0);
        assert!(!dialog.select_crew_team(1));
        assert!(!dialog.select_crew_provider(usize::MAX));
    }

    #[test]
    fn crew_selection_clears_stale_filters_and_errors() {
        let mut dialog = dialog(ProviderPane::Models);
        dialog.options[0].id = "crewrouter".to_owned();
        dialog.crew_library = Some(
            serde_json::from_value(serde_json::json!({
                "teams": [{"id":"team","name":"Team","description":"","is_personal":false,"is_default":false,"providers":[
                    {"id":"provider","name":"Provider","notes":"","enabled":true,"hidden":false,"model_count":1,"visible_model_count":1,"tags":[],"models":[],"models_loaded":false}
                ]}],
                "starred_models": [], "total_models": 1
            }))
            .unwrap(),
        );
        dialog.crew_filter = "stale".to_owned();
        dialog.error = Some("stale error".to_owned());
        dialog.crew_nav = CrewNav::Models;
        assert!(dialog.select_crew_provider(0));
        assert_eq!(dialog.crew_nav, CrewNav::Providers);
        assert!(dialog.crew_filter.is_empty());
        assert!(dialog.error.is_none());
    }

    #[test]
    fn crew_filter_mutations_reset_model_selection_and_support_clear() {
        let mut dialog = dialog(ProviderPane::Models);
        dialog.crew_nav = CrewNav::Models;
        dialog.crew_model_selected = 4;
        dialog.filter_crew_models('x');
        assert_eq!(dialog.crew_filter, "x");
        assert_eq!(dialog.crew_model_selected, 0);
        dialog.crew_model_selected = 3;
        dialog.filter_crew_models('y');
        assert_eq!(dialog.crew_filter, "xy");
        assert_eq!(dialog.crew_model_selected, 0);
        dialog.crew_model_selected = 2;
        dialog.backspace_crew_filter();
        assert_eq!(dialog.crew_filter, "x");
        assert_eq!(dialog.crew_model_selected, 0);
        dialog.clear_crew_filter();
        assert!(dialog.crew_filter.is_empty());
        assert_eq!(dialog.crew_model_selected, 0);
    }

    #[test]
    fn pane_transitions_preserve_add_and_empty_model_guards() {
        let mut dialog = dialog(ProviderPane::Providers);
        dialog.selected = 0;
        dialog.show_models();
        assert_eq!(dialog.pane, ProviderPane::Models);

        dialog.selected = 1;
        dialog.pane = ProviderPane::Providers;
        dialog.show_models();
        assert_eq!(dialog.pane, ProviderPane::Providers);
        dialog.show_providers();
        assert_eq!(dialog.pane, ProviderPane::Providers);
        dialog.set_models_pane();
        assert_eq!(dialog.pane, ProviderPane::Models);
    }

    #[test]
    fn crew_filtered_routing_selection_checks_visibility_and_updates_pane() {
        let mut dialog = dialog(ProviderPane::Providers);
        dialog.crew_nav = CrewNav::Models;
        assert!(!dialog.select_crew_model_for_routing());
        assert_eq!(dialog.model_selected, 0);
        assert_eq!(dialog.pane, ProviderPane::Providers);
        dialog.crew_model_selected = usize::MAX;
        assert!(!dialog.select_crew_model_for_routing());
    }

    #[test]
    fn crew_selection_handles_empty_and_extreme_indices() {
        let mut dialog = dialog(ProviderPane::Providers);
        dialog.crew_nav = CrewNav::Teams;
        dialog.crew_team_selected = usize::MAX;
        dialog.move_crew_selection(true);
        assert_eq!(dialog.crew_team_selected, 0);
        dialog.move_crew_selection(false);
        assert_eq!(dialog.crew_team_selected, 0);
        dialog.crew_nav = CrewNav::Models;
        dialog.crew_model_selected = usize::MAX;
        dialog.move_crew_selection(true);
        assert_eq!(dialog.crew_model_selected, 0);
    }

    #[test]
    fn filtering_trims_ignores_case_and_preserves_model_order() {
        let models: Vec<blora_crewrouter::CrewModel> = serde_json::from_value(serde_json::json!([
            {"id": "other"}, {"id": "first", "series": "Reasoning"},
            {"id": "second", "alias": "reasoning fast"}
        ]))
        .unwrap();

        let filtered = filter_crew_models(&models, " ReAsOnInG ")
            .map(|model| model.model_id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(filtered, ["first", "second"]);
        assert_eq!(filter_crew_models(&models, "missing").count(), 0);
        assert_eq!(filter_crew_models(&models, " ").count(), 3);
    }
}
