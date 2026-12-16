use super::*;

impl RightPanel {
    pub fn event(&mut self, event: &Event, runtime: &Runtime, workspace: &Path) -> bool {
        if self.document_picker_events(event) {
            return true;
        }

        if self.active == Tab::Files && self.files.comparison.is_some() {
            let action = if let Event::Mouse(mouse) = event {
                self.hit_action_at(mouse.column, mouse.row)
            } else {
                None
            };
            if self
                .files
                .comparison_event(event, &mut self.focused, self.area.get(), action)
            {
                return true;
            }
        }
        if let Event::Mouse(mouse) = event {
            return self.mouse_event(mouse, runtime, workspace);
        }
        if !self.focused || self.area.get().is_none() {
            return false;
        }
        if self.file_modal_key_event(event) {
            return true;
        }
        if self.file_search_event(event) {
            return true;
        }
        if let Event::Key(key) = event {
            if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
                return true;
            }
            if self.file_key_event(*key) {
                return true;
            }
            if key.modifiers.contains(KeyModifiers::CONTROL) {
                match key.code {
                    KeyCode::Char('g') => {
                        self.focused = false;
                        return true;
                    }
                    KeyCode::Char('q') if self.files.any_dirty() => {
                        self.guard_file_leave();
                        return true;
                    }
                    KeyCode::Char('q') => return false,
                    KeyCode::Char('w') => {
                        self.close(self.active);
                        return true;
                    }
                    KeyCode::Char('c') if self.active == Tab::Chat => {
                        if let Some(chat) = self.chat.as_mut() {
                            chat.cancel.cancel();
                            chat.queue.clear();
                        }
                        return true;
                    }
                    _ => {}
                }
            }
            if key.code == KeyCode::Tab
                && !(self.active == Tab::Files && self.files.editor.is_some())
                && (self.active != Tab::Terminal || key.modifiers.contains(KeyModifiers::CONTROL))
            {
                if let Some(next) = self.cycle_tab() {
                    self.active = next;
                    return true;
                }
            }
        }
        match self.active {
            Tab::Terminal => {
                self.terminal_event(event);
            }
            Tab::Files => {
                self.files_event(event);
            }
            Tab::Chat => {
                if let Some(chat) = self.chat.as_mut()
                    && chat::handle_event(chat, event, Some(runtime))
                {
                    return true;
                }
            }
            Tab::Agents => {}
            _ => {}
        }
        true
    }
}
