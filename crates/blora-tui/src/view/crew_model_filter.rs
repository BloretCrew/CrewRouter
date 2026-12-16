// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! CrewRouter model search shared by provider-dialog rendering and selection.

pub(super) fn filter_crew_models<'a>(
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
    use super::filter_crew_models;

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
