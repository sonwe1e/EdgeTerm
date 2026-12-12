//! Outbound session proxies. The caller bounds the complete handshake with its
//! connect deadline. Never retry directly or resolve a target DNS name locally.
use std::io::{Error, ErrorKind, Result};
use std::net::IpAddr;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

fn invalid(reason: &'static str) -> Error {
    Error::new(ErrorKind::InvalidInput, reason)
}

fn host_name(host: &str) -> Result<&str> {
    let bare = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    if bare.parse::<IpAddr>().is_ok()
        || (!host.is_empty()
            && host.len() <= 255
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b)))
    {
        Ok(bare)
    } else {
        Err(invalid("invalid proxy or destination hostname"))
    }
}

fn parse(value: &str) -> Result<(&str, &str, u16)> {
    let bad = || invalid("expected http://host:port or socks5://host:port without credentials");
    let (kind, addr) = value.split_once("://").ok_or_else(bad)?;
    if !matches!(kind, "http" | "socks5") {
        return Err(bad());
    }
    let (host, port) = addr.rsplit_once(':').ok_or_else(bad)?;
    if host.contains(':') && !host.starts_with('[') {
        return Err(bad());
    }
    let port = port
        .parse::<u16>()
        .ok()
        .filter(|p| *p > 0)
        .ok_or_else(bad)?;
    Ok((kind, host_name(host)?, port))
}

pub fn validate(profile: &crate::model::SessionProfile) -> crate::error::Result<()> {
    if let Some(proxy) = &profile.proxy {
        if !profile.is_ssh_transport()
            && !matches!(
                profile.kind,
                crate::model::SessionKind::Telnet | crate::model::SessionKind::Ftp
            )
        {
            return Err(crate::error::AppError::invalid_input(
                "this protocol does not support a proxy",
            ));
        }
        parse(proxy).map_err(|e| crate::error::AppError::invalid_input(e.to_string()))?;
        if !profile.jump_ids().is_empty() {
            return Err(crate::error::AppError::invalid_input(
                "configure the proxy on the first jump host",
            ));
        }
    }
    if let Some(alias) = &profile.host_key_alias {
        if alias.is_empty()
            || alias.contains([',', '*', '?', '!', '|', '#', '@'])
            || alias.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(crate::error::AppError::invalid_input(
                "invalid SSH HostKeyAlias",
            ));
        }
    }
    Ok(())
}

pub async fn connect(proxy: Option<&str>, host: &str, port: u16) -> Result<TcpStream> {
    let Some(value) = proxy else {
        return TcpStream::connect((host, port)).await;
    };
    let (kind, gateway, gateway_port) = parse(value)?;
    let target = host_name(host)?;
    let mut stream = TcpStream::connect((gateway, gateway_port)).await?;
    if kind == "http" {
        let addr = if target.contains(':') {
            format!("[{target}]:{port}")
        } else {
            format!("{target}:{port}")
        };
        stream
            .write_all(format!("CONNECT {addr} HTTP/1.1\r\nHost: {addr}\r\n\r\n").as_bytes())
            .await?;
        // Do not consume any bytes of a coalesced SSH banner.
        let mut header = Vec::new();
        while !header.ends_with(b"\r\n\r\n") {
            if header.len() >= 16384 {
                return Err(invalid("proxy response headers too large"));
            }
            header.push(stream.read_u8().await?);
        }
        let status = header.split(|b| *b == b'\n').next().unwrap_or_default();
        if !(status.starts_with(b"HTTP/1.1 ") || status.starts_with(b"HTTP/1.0 "))
            || status.get(9..12) != Some(b"200")
            || !matches!(status.get(12), Some(b' ' | b'\r'))
        {
            return Err(invalid(
                "HTTP proxy rejected CONNECT (unauthenticated proxies only)",
            ));
        }
    } else {
        stream.write_all(&[5, 1, 0]).await?;
        if stream.read_u16().await? != 0x0500 {
            return Err(invalid("SOCKS5 proxy requires unsupported authentication"));
        }
        let mut request = vec![5, 1, 0];
        match target.parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => {
                request.push(1);
                request.extend(ip.octets());
            }
            Ok(IpAddr::V6(ip)) => {
                request.push(4);
                request.extend(ip.octets());
            }
            Err(_) => {
                request.extend([3, target.len() as u8]);
                request.extend(target.as_bytes());
            }
        }
        request.extend(port.to_be_bytes());
        stream.write_all(&request).await?;
        let mut reply = [0; 4];
        stream.read_exact(&mut reply).await?;
        if reply[..3] != [5, 0, 0] {
            return Err(invalid("SOCKS5 proxy rejected CONNECT"));
        }
        let size = match reply[3] {
            1 => 4,
            4 => 16,
            3 => stream.read_u8().await? as usize,
            _ => return Err(invalid("invalid SOCKS5 response")),
        };
        stream.read_exact(&mut [0; 257][..size + 2]).await?;
    }
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn proxy_does_not_accept_credentials_or_paths() {
        for bad in [
            "http://me:secret@host:80",
            "https://host:443",
            "socks5://host:0",
            "http://host:80/path",
            "http://a\r\nb:80",
        ] {
            assert!(parse(bad).is_err());
        }
        assert_eq!(
            parse("socks5://[::1]:1080").unwrap(),
            ("socks5", "::1", 1080)
        );
    }

    #[tokio::test]
    async fn refused_proxy_does_not_retry_directly() {
        let destination = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", proxy.local_addr().unwrap());
        let peer = tokio::spawn(async move {
            let (mut s, _) = proxy.accept().await.unwrap();
            let mut data = [0; 512];
            let _ = s.read(&mut data).await.unwrap();
            s.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                .await
                .unwrap();
        });
        assert!(connect(
            Some(&url),
            "127.0.0.1",
            destination.local_addr().unwrap().port()
        )
        .await
        .is_err());
        peer.await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), destination.accept())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn proxy_preserves_target_dns_and_first_bytes() {
        for kind in ["http", "socks5"] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy = format!("{kind}://{}", listener.local_addr().unwrap());
            let peer = tokio::spawn(async move {
                let (mut s, _) = listener.accept().await.unwrap();
                if kind == "http" {
                    let expected =
                        b"CONNECT lab.invalid:22 HTTP/1.1\r\nHost: lab.invalid:22\r\n\r\n";
                    let mut buf = vec![0; expected.len()];
                    s.read_exact(&mut buf).await.unwrap();
                    assert_eq!(buf, expected);
                    s.write_all(b"HTTP/1.1 200 OK\r\n\r\nSSH").await.unwrap();
                } else {
                    let mut hello = [0; 3];
                    s.read_exact(&mut hello).await.unwrap();
                    assert_eq!(hello, [5, 1, 0]);
                    s.write_all(&[5, 0]).await.unwrap();
                    let mut buf = [0; 18];
                    s.read_exact(&mut buf).await.unwrap();
                    assert_eq!(&buf, b"\x05\x01\x00\x03\x0blab.invalid\x00\x16");
                    s.write_all(b"\x05\x00\x00\x01\0\0\0\0\0\0SSH")
                        .await
                        .unwrap();
                }
            });
            let mut stream = tokio::time::timeout(
                std::time::Duration::from_secs(4),
                connect(Some(&proxy), "lab.invalid", 22),
            )
            .await
            .unwrap()
            .unwrap();
            let mut banner = [0; 3];
            stream.read_exact(&mut banner).await.unwrap();
            assert_eq!(&banner, b"SSH");
            peer.await.unwrap();
        }
    }
}
