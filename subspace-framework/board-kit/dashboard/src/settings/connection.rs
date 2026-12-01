//! Registration requirements for the shell-owned private service editor.
//! Shared connection drafts and Space-owned secrets.

/// A Space-owned secret key, edited by the shell rather than the Space view.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct SecretField {
    pub key: &'static str,
    pub label: &'static str,
    pub env_var: Option<&'static str>,
}

impl SecretField {
    pub const fn new(key: &'static str, label: &'static str) -> Self {
        Self {
            key,
            label,
            env_var: None,
        }
    }

    /// Informational only: the Space owns environment credential resolution.
    // qual:api (Space crates outside the Framework declare credential variables)
    pub const fn with_env_var(mut self, name: &'static str) -> Self {
        self.env_var = Some(name);
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(usize)]
pub enum ConnectionToken {
    // Stable positions in the shell's shared service editor, including control IDs.
    GitHub = 0,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectionField {
    Token(ConnectionToken),
    /// Keep, replace or clear this key in this Space's settings file.
    Secret(SecretField),
    /// The shared account picker, token and their existing help text.
    GitHubCredentials,
    Repositories,
    Note(&'static str),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ConnectionSettings {
    fields: &'static [ConnectionField],
}

impl ConnectionSettings {
    pub const fn new(fields: &'static [ConnectionField]) -> Self {
        Self { fields }
    }

    /// The keys of the declared secret fields.
    ///
    /// ```
    /// use subspace_dashboard::settings::{ConnectionField, ConnectionSettings, SecretField};
    /// const FIELDS: &[ConnectionField] = &[
    ///     ConnectionField::Secret(SecretField::new("token", "Example token")
    ///         .with_env_var("EXAMPLE_TOKEN")),
    /// ];
    /// assert_eq!(ConnectionSettings::new(FIELDS).secret_keys(), ["token"]);
    /// ```
    pub fn secret_keys(self) -> Vec<&'static str> {
        self.fields
            .iter()
            .filter_map(|field| match field {
                ConnectionField::Secret(secret) => Some(secret.key),
                _ => None,
            })
            .collect()
    }

    pub const fn fields(&self) -> &'static [ConnectionField] {
        self.fields
    }
}

#[cfg(test)]
mod tests {
    use super::{ConnectionField, ConnectionSettings, ConnectionToken, SecretField};

    #[test]
    fn fields_are_explicit_and_default_to_no_requirements() {
        assert!(ConnectionSettings::default().fields().is_empty());
        let settings = ConnectionSettings::new(&[ConnectionField::Token(ConnectionToken::GitHub)]);
        assert_eq!(
            settings.fields(),
            &[ConnectionField::Token(ConnectionToken::GitHub)]
        );
    }

    #[test]
    fn a_space_declares_named_secrets_without_shared_service_variants() {
        let secret = SecretField::new("token", "Example token").with_env_var("EXAMPLE_TOKEN");
        const FIELDS: &[ConnectionField] = &[ConnectionField::Secret(
            SecretField::new("token", "Example token").with_env_var("EXAMPLE_TOKEN"),
        )];
        let settings = ConnectionSettings::new(FIELDS);
        assert!(ConnectionSettings::default().secret_keys().is_empty());
        assert_eq!(settings.secret_keys(), ["token"]);
        assert_eq!(settings.fields(), &[ConnectionField::Secret(secret)]);
        assert_eq!(secret.label, "Example token");
        assert_eq!(secret.env_var, Some("EXAMPLE_TOKEN"));
    }
}
