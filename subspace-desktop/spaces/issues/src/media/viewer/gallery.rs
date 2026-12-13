use crate::Issues;
use subspace_api_client::{media::IssueImage, model::IssueMedia};

/// The caller selects the list that supplies the viewer's navigation.
#[derive(Clone, PartialEq, Eq)]
pub(crate) enum ImageSet {
    Issue,
    Single,
    EvidenceEntry(String),
}

#[derive(Default)]
pub(super) struct Gallery<'a> {
    pub(super) images: &'a [IssueImage],
    pub(super) more: bool,
    partial: bool,
}

#[derive(Clone, Copy, Default)]
pub(super) struct Position {
    pub(super) index: usize,
    pub(super) count: usize,
    pub(super) more: bool,
    pub(super) partial: bool,
}

impl ImageSet {
    /// Uses the issue's media and comment anchors, including single attachments.
    pub(super) fn is_issue_backed(&self) -> bool {
        matches!(self, Self::Issue | Self::Single)
    }

    pub(in crate::media) fn for_media(media: &IssueMedia) -> Self {
        if media.kind == "file" || media.is_standalone() {
            Self::Single
        } else {
            Self::Issue
        }
    }

    pub(super) fn gallery<'a>(&self, issues: &'a Issues) -> Option<Gallery<'a>> {
        match self {
            Self::Issue => {
                let images = issues.issue_view.snapshot.as_ref()?.images();
                Some(Gallery {
                    images: images.items(),
                    more: images.has_more(),
                    partial: images.is_partial(),
                })
            }
            Self::EvidenceEntry(entry) => Some(Gallery {
                images: issues.issue_evidence_images(entry)?,
                ..Gallery::default()
            }),
            Self::Single => None,
        }
    }

    pub(super) fn position(&self, issues: &Issues, media_id: &str) -> Option<Position> {
        if *self == Self::Single {
            return Some(Position {
                count: 1,
                ..Position::default()
            });
        }
        let gallery = self.gallery(issues)?;
        let index = gallery
            .images
            .iter()
            .position(|image| image.media.media_id == media_id)?;
        Some(Position {
            index,
            count: gallery.images.len(),
            more: gallery.more,
            partial: gallery.partial,
        })
    }
}
