// SPDX-License-Identifier: GPL-3.0-or-later

use super::*;

#[derive(Default)]
pub(in crate::right_panel) struct WorkspaceState {
    saved: Option<(PathBuf, String, std::time::Instant)>,
    pending: Vec<(PathBuf, String)>,
    restored_root: PathBuf,
}

impl WorkspaceState {
    pub(in crate::right_panel) fn save_if_due(
        &mut self,
        files: &Files,
        runtime: &Runtime,
        workspace: &Path,
    ) {
        self.flush(runtime);
        if !files.root.as_os_str().is_empty()
            && files.root == self.restored_root
            && !files.restoring_workspace()
        {
            let state = files.workspace_state();
            let changed = self
                .saved
                .as_ref()
                .is_none_or(|(root, saved, _)| root != &files.root || saved != &state);
            let due = files.root != workspace
                || self.saved.as_ref().is_none_or(|(_, _, saved_at)| {
                    saved_at.elapsed() >= std::time::Duration::from_secs(1)
                });
            if changed
                && due
                && runtime
                    .set_tui_editor_workspace(&editor::workspace_key(&files.root), &state)
                    .is_ok()
            {
                self.saved = Some((files.root.clone(), state, std::time::Instant::now()));
            }
        }
    }

    pub(in crate::right_panel) fn restore_if_changed(
        &mut self,
        files: &mut Files,
        runtime: &Runtime,
    ) {
        if files.root != self.restored_root {
            self.restore(files, runtime);
        }
    }

    pub(in crate::right_panel) fn reset_restored_root(&mut self) {
        self.restored_root.clear();
    }

    pub(in crate::right_panel) fn queue(&mut self, files: &Files) {
        if !files.root.as_os_str().is_empty() && !files.restoring_workspace() {
            self.pending.retain(|(root, _)| root != &files.root);
            self.pending
                .push((files.root.clone(), files.workspace_state()));
        }
    }

    pub(in crate::right_panel) fn persist(&mut self, files: &Files, runtime: &Runtime) {
        self.queue(files);
        self.flush(runtime);
    }

    #[cfg(test)]
    pub(in crate::right_panel) fn pending_count(&self) -> usize {
        self.pending.len()
    }

    fn restore(&mut self, files: &mut Files, runtime: &Runtime) {
        self.restored_root = files.root.clone();
        if let Ok(Some(state)) = runtime.tui_editor_workspace(&editor::workspace_key(&files.root)) {
            self.saved = Some((files.root.clone(), state.clone(), std::time::Instant::now()));
            files.restore_workspace(&state);
        }
    }

    fn flush(&mut self, runtime: &Runtime) {
        self.pending.retain(|(root, state)| {
            runtime
                .set_tui_editor_workspace(&editor::workspace_key(root), state)
                .is_err()
        });
    }
}
