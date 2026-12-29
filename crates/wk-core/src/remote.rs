//! What a git remote's address says about which repository it is. As
//! `parseRemoteUrl` in `packages/workit-core/src/git/rev.ts` reads it, but
//! stricter: two addresses are one only when they surely are.

/// These ignore the case of a path and a slash before it.
const FORGES: &[&str] = &["github.com", "gitlab.com", "bitbucket.org"];

/// A remote on another machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Address {
    /// Written `host:path`, where a path without a leading slash starts in the
    /// home of the ssh user. In a URL it always starts at the root.
    scp: bool,
    host: String,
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
        parsed.user = parsed.user.filter(|user| user != "git");
        Some(parsed)
    }

    #[must_use]
    pub fn host(&self) -> String {
        let lower = self.host.to_lowercase();
        let trimmed = lower.strip_suffix('.').unwrap_or(&lower);
        match trimmed {
            "ssh.github.com" => "github.com".to_owned(),
            "altssh.gitlab.com" => "gitlab.com".to_owned(),
            other => other.to_owned(),
        }
    }

    #[must_use]
    pub fn repo_path(&self) -> &str {
        self.path.trim_start_matches('/')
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
            None if FORGES.contains(&host) => format!("{host}{port}/{}", path.to_lowercase()),
            // Perhaps a plain server, with files, where `Demo` is not `demo`.
            None if self.scp && self.path.starts_with('/') => format!("{host}{port}//{path}"),
            None => format!("{host}{port}/{path}"),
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
        scp: true,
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
        scp: false,
        host: host.to_owned(),
        port: (!port.is_empty() && port != default_port).then(|| port.to_owned()),
        // Only ssh has a user whose home counts.
        user: user.filter(|_| ssh),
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
    fn only_a_forge_ignores_case_and_a_leading_slash() {
        let of = |host: &str| {
            ["/srv/x", "srv/x", "srv/X"].map(|path| identity(&format!("git@{host}:{path}")))
        };
        for forge in ["github.com", "gitlab.com", "bitbucket.org"] {
            let [one, two, three] = of(forge);
            assert!(one == two && two == three, "{forge}");
        }
        let [one, two, three] = of("git.example");
        assert!(one != two && two != three && one != three);
        assert_eq!(identity("https://git.example/srv/x"), two);
        // The same file, but nothing says so: two.
        assert_ne!(identity("ssh://git@git.example/srv/x"), one);
    }

    #[test]
    fn an_ssh_alias_stands_for_itself() {
        assert_ne!(
            identity("git@work-gh:acme/demo.git"),
            identity("https://github.com/acme/demo")
        );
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
