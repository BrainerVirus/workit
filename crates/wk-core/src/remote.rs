//! What a git remote's address says about which repository it is. As
//! `parseRemoteUrl` and `resolveSshHost` in `packages/workit-core/src/git/rev.ts`
//! read it, but stricter: two addresses are one only when they surely are.

/// A remote on another machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Address {
    /// Reached through ssh, whose config may give the host another name.
    pub ssh: bool,
    pub host: String,
    port: Option<String>,
    /// Whose home a relative path is in, on a plain ssh server. A forge has
    /// one user for everybody, `git`, which says nothing.
    user: Option<String>,
    path: String,
}

impl Address {
    /// `None` for a path on this machine and for what is no address.
    #[must_use]
    pub fn parse(address: &str) -> Option<Self> {
        let address = address.trim();
        let mut parsed = match address.split_once("://") {
            Some((scheme, rest)) => url(scheme, rest)?,
            None => scp(address)?,
        };
        let name = parsed.path.trim_end_matches('/');
        let name = name.strip_suffix(".git").unwrap_or(name);
        if parsed.host.is_empty() || name.trim_start_matches('/').is_empty() {
            return None;
        }
        parsed.path = name.to_owned();
        parsed.user = parsed.user.filter(|user| parsed.ssh && user != "git");
        Some(parsed)
    }

    /// With the host and port that `ssh -G <host>` printed.
    #[must_use]
    pub fn with_ssh_config(mut self, printed: &str) -> Self {
        let value = |key: &str| {
            printed.lines().find_map(|line| {
                let (found, value) = line.split_once(' ')?;
                (found == key).then(|| value.trim().to_owned())
            })
        };
        if let Some(host) = value("hostname") {
            self.host = host;
        }
        // A port in the address wins, as it does for ssh.
        self.port = self
            .port
            .or_else(|| value("port").filter(|port| port != "22"));
        self
    }

    /// `host[:port]/path` without scheme and password: the same for the ssh
    /// and the https address of a repository on a forge.
    #[must_use]
    pub fn identity(&self) -> String {
        let host = self.host.to_lowercase();
        // The forges' ssh over the https port.
        let (host, port) = match host.strip_suffix('.').unwrap_or(&host) {
            "ssh.github.com" => ("github.com", None),
            "altssh.gitlab.com" => ("gitlab.com", None),
            host => (host, self.port.as_deref()),
        };
        let port = port.map(|port| format!(":{port}")).unwrap_or_default();
        let path = self.path.trim_start_matches('/');
        match &self.user {
            // Forges ignore case.
            None => format!("{host}{port}/{}", path.to_lowercase()),
            // A plain server: files, where `Demo` is not `demo`, and a path
            // without a leading slash starts in the user's home.
            Some(_) if self.path.starts_with('/') && !self.path.starts_with("/~") => {
                format!("{host}{port}//{path}")
            }
            Some(user) => format!(
                "{user}@{host}{port}/{}",
                path.strip_prefix("~/").unwrap_or(path)
            ),
        }
    }
}

/// `[user@]host:path`.
fn scp(address: &str) -> Option<Address> {
    let (place, path) = address.split_once(':')?;
    // A path with a colon, a Windows drive, a remote helper (`ext::…`), or a
    // password, which is no part of this form.
    if place.contains(['/', '\\'])
        || place.starts_with('.')
        || (place.len() == 1 && path.starts_with(['/', '\\']))
        || path.starts_with(':')
        || path.split('/').next()?.contains('@')
    {
        return None;
    }
    let (user, host) = split_user(place);
    let spaced = host.contains(|c: char| c.is_whitespace() || c == '@');
    (!spaced).then(|| Address {
        ssh: true,
        host: host.to_owned(),
        port: None,
        user,
        path: path.to_owned(),
    })
}

fn url(scheme: &str, rest: &str) -> Option<Address> {
    let (ssh, default_port) = match scheme.to_ascii_lowercase().as_str() {
        "https" => (false, "443"),
        "http" => (false, "80"),
        "git" => (false, "9418"),
        "ssh" | "git+ssh" | "ssh+git" => (true, "22"),
        _ => return None,
    };
    let rest = rest.split(['?', '#']).next()?;
    let (place, path) = rest.split_at(rest.find('/')?);
    let (user, place) = split_user(place);
    // The colons of an IPv6 address are inside brackets.
    let (host, port) = match place.rsplit_once(':') {
        Some((host, port)) if !port.contains(']') => (host, port),
        _ => (place, ""),
    };
    Some(Address {
        ssh,
        host: host.to_owned(),
        port: (!port.is_empty() && port != default_port).then(|| port.to_owned()),
        user,
        path: percent_decoded(path)?,
    })
}

/// The user, without a password, and the rest.
fn split_user(place: &str) -> (Option<String>, &str) {
    match place.rsplit_once('@') {
        Some((user, host)) => (user.split(':').next().map(str::to_owned), host),
        None => (None, place),
    }
}

fn percent_decoded(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        if byte == b'%' {
            let digits = [rest.next()?, rest.next()?];
            let digits = std::str::from_utf8(&digits).ok()?;
            bytes.push(u8::from_str_radix(digits, 16).ok()?);
        } else {
            bytes.push(byte);
        }
    }
    String::from_utf8(bytes).ok()
}

/// Whether the address can be a path on this machine: neither a URL with a
/// scheme nor `user@host:path`.
#[must_use]
pub fn may_be_local(address: &str) -> bool {
    let user_host = address
        .split_once('@')
        .is_some_and(|(user, rest)| !user.contains(['/', '\\']) && rest.contains(':'));
    !address.contains("://") && !user_host
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(address: &str) -> Option<String> {
        Address::parse(address).map(|address| address.identity())
    }

    #[test]
    fn every_address_of_one_repository_gives_one_identity() {
        for address in [
            "git@github.com:Acme/Demo.git",
            "github.com:acme/demo",
            "ssh://git@github.com/acme/demo.git",
            "ssh://git@github.com:22/acme/demo.git",
            "ssh://git@ssh.github.com:443/acme/demo.git",
            "https://github.com/acme/demo",
            "https://alice:token@GitHub.com:443/acme/demo.git/",
            "https://github.com/%61cme/demo.git?x=1",
            "git://github.com.:9418/acme/demo",
            " https://github.com/acme/demo\n",
        ] {
            assert_eq!(
                identity(address).as_deref(),
                Some("github.com/acme/demo"),
                "{address}"
            );
        }
    }

    #[test]
    fn a_port_and_a_deeper_path_make_another_repository() {
        for (address, expected) in [
            (
                "ssh://git@git.example:2222/g/sub/p.git",
                "git.example:2222/g/sub/p",
            ),
            ("https://git.example:8443/g/p", "git.example:8443/g/p"),
            ("ssh://git@[::1]:2222/g/p", "[::1]:2222/g/p"),
            ("ssh://git@[::1]/g/p", "[::1]/g/p"),
        ] {
            assert_eq!(identity(address).as_deref(), Some(expected), "{address}");
        }
    }

    #[test]
    fn on_a_plain_server_each_home_and_each_spelling_is_its_own() {
        let apart = [
            "alice@host:demo",
            "bob@host:demo",
            "bob@host:Demo",
            "alice@host:/srv/demo",
            "alice@host:srv/demo",
            "git@host:demo",
        ];
        for (at, one) in apart.iter().enumerate() {
            for other in apart.iter().skip(at + 1) {
                assert_ne!(identity(one), identity(other), "{one} {other}");
            }
        }
        for (one, other) in [
            ("alice@host:/srv/demo", "bob@host:/srv/demo.git"),
            ("alice@host:/srv/demo", "ssh://alice@host/srv/demo"),
            ("alice@host:demo", "ssh://alice@host:22/~/demo"),
        ] {
            assert_eq!(identity(one), identity(other), "{one} {other}");
        }
    }

    #[test]
    fn ssh_config_names_the_host_behind_an_alias() {
        let at = |address: &str, printed: &str| {
            Address::parse(address)
                .unwrap()
                .with_ssh_config(printed)
                .identity()
        };
        let github = "user git\nhostname github.com\nport 22\n";
        assert_eq!(at("git@work-gh:o/r.git", github), "github.com/o/r");
        let over_https = "hostname ssh.github.com\nport 443\n";
        assert_eq!(at("git@github.com:o/r", over_https), "github.com/o/r");
        let own_port = "hostname git.example\nport 2222\n";
        assert_eq!(at("git@corp:o/r", own_port), "git.example:2222/o/r");
        assert_eq!(at("ssh://git@corp:99/o/r", own_port), "git.example:99/o/r");
        assert_eq!(at("git@corp:o/r", ""), "corp/o/r");
    }

    #[test]
    fn a_path_a_helper_or_nonsense_has_no_identity() {
        for address in [
            "",
            "/srv/git/demo.git",
            "../demo",
            "./a:b",
            r"C:\repos\demo",
            "C:/repos/demo",
            "file:///srv/git/demo.git",
            "ext::ssh -i key %S demo",
            "alice:secret@github.com:acme/demo",
            "https://github.com/",
            "https://github.com/acme/%zz",
        ] {
            assert_eq!(identity(address), None, "{address}");
        }
    }

    #[test]
    fn only_an_address_without_scheme_or_user_may_be_local() {
        assert!(may_be_local("/srv/git/demo"));
        assert!(may_be_local(r"C:\repos\demo"));
        assert!(may_be_local("../a@b/demo"));
        assert!(!may_be_local("git@github.com:acme/demo"));
        assert!(!may_be_local("https://github.com/acme/demo"));
    }
}
