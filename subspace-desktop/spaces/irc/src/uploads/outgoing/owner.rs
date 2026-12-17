//! A channel or a retained reply owns its own attachment draft. The upload
//! pipeline is shared and uses the owner's fixed IRC destination.

use gpui_kit::{Context, Entity, Window};
use subspace_client_irc::BufferKey;
use subspace_framework::dashboard::ChatInput;

use super::Tray;
use crate::{compose::reply::ReplyDraft, conversation::Conversation, hub::Hub};

pub(crate) trait Owner: Sized + 'static {
    fn tray(&self) -> &Tray;
    fn tray_mut(&mut self) -> &mut Tray;
    fn input(&self) -> &Entity<ChatInput>;
    fn hub(&self) -> &Entity<Hub>;
    fn buffer(&self) -> &BufferKey;
    fn reply_root(&self) -> Option<&str>;
    fn revalidate(&mut self, cx: &mut Context<Self>);
    fn remember_sent(&mut self, text: String);
    fn focus_input(&self, window: &mut Window, cx: &mut Context<Self>);
}

impl Owner for Conversation {
    fn tray(&self) -> &Tray {
        &self.tray
    }
    fn tray_mut(&mut self) -> &mut Tray {
        &mut self.tray
    }
    fn input(&self) -> &Entity<ChatInput> {
        &self.draft.entity
    }
    fn hub(&self) -> &Entity<Hub> {
        &self.hub
    }
    fn buffer(&self) -> &BufferKey {
        &self.buffer
    }
    fn reply_root(&self) -> Option<&str> {
        None
    }
    fn revalidate(&mut self, cx: &mut Context<Self>) {
        crate::compose::revalidate(self, cx);
        cx.emit(crate::conversation::ConversationEvent::DraftsChanged);
    }
    fn remember_sent(&mut self, text: String) {
        self.draft.recall.push(text);
    }
    fn focus_input(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.focus_composer(window, cx);
    }
}

impl Owner for ReplyDraft {
    fn tray(&self) -> &Tray {
        &self.tray
    }
    fn tray_mut(&mut self) -> &mut Tray {
        &mut self.tray
    }
    fn input(&self) -> &Entity<ChatInput> {
        &self.input
    }
    fn hub(&self) -> &Entity<Hub> {
        &self.hub
    }
    fn buffer(&self) -> &BufferKey {
        &self.buffer
    }
    fn reply_root(&self) -> Option<&str> {
        Some(self.root())
    }
    fn revalidate(&mut self, cx: &mut Context<Self>) {
        self.attachments_changed(cx);
    }
    fn remember_sent(&mut self, text: String) {
        self.recall.push(text);
    }
    fn focus_input(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.focus(window, cx);
    }
}
