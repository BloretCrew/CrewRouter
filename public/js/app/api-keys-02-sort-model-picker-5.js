// public/js/app/api-keys-02-sort-model-picker.js — extracted key-tools methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
toggleKeyModelPickerTeam(teamIndex) {
      const root = document.getElementById('keyModelPickerContent');
      const teamEl = root?.querySelector(`[data-picker-team-index="${teamIndex}"]`);
      if (teamEl) teamEl.classList.toggle('collapsed');
    },

    async toggleKeyModelPickerProvider(teamIndex, providerIndex) {
      const root = document.getElementById('keyModelPickerContent');
      const providerEl = root?.querySelector(`[data-picker-provider-index="${teamIndex}-${providerIndex}"]`);
      if (!providerEl) return;
      if (!providerEl.classList.contains('collapsed')) {
        providerEl.classList.add('collapsed');
        return;
      }

      const teamId = providerEl.getAttribute('data-team-id');
      const providerId = providerEl.getAttribute('data-provider-id');
      const { team, provider } = this._findKeyPickerTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      providerEl.classList.remove('collapsed');
      if (!provider.models_loaded || provider.models_query_key !== this._getKeyPickerProviderModelsQueryKey(team, provider)) {
        await this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
      } else {
        this._renderKeyPickerProviderModelsInto(providerEl, provider, team);
      }
    },

    _findKeyPickerTeamProvider(teamId, providerId) {
      const team = (this._keyModelPicker?.data?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      return { team, provider };
    },

    _keyPickerProviderKey(team, provider) {
      return `keyPicker::${team.team_id}::${provider.provider_id}`;
    },

    _getKeyPickerProviderModelsQuery(team, provider, page = 1) {
      const ctx = this._keyModelPicker || {};
      const rawSearch = (ctx.search || '').trim();
      const normalizedSearch = rawSearch.toLowerCase();
      const teamMatch = normalizedSearch && (team.team_name || '').toLowerCase().includes(normalizedSearch);
      const providerMatch = normalizedSearch && (provider.provider_name || '').toLowerCase().includes(normalizedSearch);
      return {
        page: Math.max(parseInt(page, 10) || 1, 1),
        limit: this._libraryProviderPageSize,
        search: teamMatch || providerMatch ? '' : rawSearch,
        series: ctx.seriesFilter || 'all',
        test: ctx.testFilter || 'all',
        sort: ctx.sort || 'default'
      };
    },

    _getKeyPickerProviderModelsQueryKey(team, provider) {
      const query = this._getKeyPickerProviderModelsQuery(team, provider, 1);
      return JSON.stringify({
        search: query.search,
        series: query.series,
        test: query.test,
        sort: query.sort
      });
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
