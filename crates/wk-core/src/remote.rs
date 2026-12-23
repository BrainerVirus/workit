//! What a git remote's address says about which repository it is. The same
//! rules as `remoteIdentity` in `packages/workit-core/src/ledger.ts` and
//! `parseRemoteUrl` in `git/rev.ts`, so rows imported from there match.

/// `host[:port]/path` in lower case, without scheme, user, password or
/// `.git`: the same for the ssh and the https address of a repository.
/// `None` for a path on this machine and for what is no address.
#[must_use]
pub fn identity(address: &str) -> Option<String> {
    let address = address.trim();
    let (place, path) = match address.split_once("://") {
        Some((scheme, rest)) => url(scheme, rest)?,
        None => scp(address)?,
    };
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    (!place.is_empty() && !path.is_empty()).then(|| format!("{place}/{path}").to_lowercase())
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

/// `[user@]host:path`.
fn scp(address: &str) -> Option<(String, String)> {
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
    let host = place.split_once('@').map_or(place, |(_, host)| host);
    let spaced = host.contains(|c: char| c.is_whitespace() || c == '@');
    (!spaced).then(|| (host.to_owned(), path.to_owned()))
}

fn url(scheme: &str, rest: &str) -> Option<(String, String)> {
    let default_port = match scheme.to_ascii_lowercase().as_str() {
        "https" => "443",
        "http" => "80",
        "ssh" | "git+ssh" | "ssh+git" | "git" => "",
        _ => return None,
    };
    let rest = rest.split(['?', '#']).next()?;
    let (place, path) = rest.split_once('/')?;
    let place = place.rsplit_once('@').map_or(place, |(_, place)| place);
    // The colons of an IPv6 address are inside brackets.
    let (host, port) = match place.rsplit_once(':') {
        Some((host, port)) if !port.contains(']') => (host, port),
        _ => (place, ""),
    };
    let host = host.strip_suffix('.').unwrap_or(host);
    let place = if port.is_empty() || port == default_port {
        host.to_owned()
    } else {
        format!("{host}:{port}")
    };
    Some((place, percent_decoded(path)?))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_address_of_one_repository_gives_one_identity() {
        for address in [
            "git@github.com:Acme/Demo.git",
            "github.com:acme/demo",
            "ssh://git@github.com/acme/demo.git",
            "https://github.com/acme/demo",
            "https://alice:token@GitHub.com:443/acme/demo.git/",
            "https://github.com/%61cme/demo.git?x=1",
            "git://github.com./acme/demo",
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
            ("ssh://git@[::1]:22/g/p", "[::1]:22/g/p"),
            ("ssh://git@[::1]/g/p", "[::1]/g/p"),
        ] {
            assert_eq!(identity(address).as_deref(), Some(expected), "{address}");
        }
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
