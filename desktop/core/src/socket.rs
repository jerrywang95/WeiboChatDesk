//! Native WebIM transport. Use one verified WSS handshake, with no redirect replay.
use std::{
    io::ErrorKind,
    net::{TcpStream, ToSocketAddrs},
    time::{Duration, Instant},
};
use tungstenite::{
    client::IntoClientRequest, http::HeaderValue, stream::MaybeTlsStream, Message, WebSocket,
};
const ENDPOINT: &str = "wss://web.im.weibo.com/im";
const ORIGIN: &str = "https://api.weibo.com";
const UA:&str="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
#[derive(Debug, PartialEq)]
pub enum Error {
    Transport,
    Handshake,
    Closed,
    Timeout,
}
pub struct Socket(WebSocket<MaybeTlsStream<TcpStream>>);
fn request(cookie: &str) -> Result<tungstenite::handshake::client::Request, Error> {
    let mut request = ENDPOINT
        .into_client_request()
        .map_err(|_| Error::Handshake)?;
    let headers = request.headers_mut();
    let mut auth = HeaderValue::from_str(cookie).map_err(|_| Error::Handshake)?;
    auth.set_sensitive(true);
    headers.insert("cookie", auth);
    headers.insert("origin", HeaderValue::from_static(ORIGIN));
    headers.insert("user-agent", HeaderValue::from_static(UA));
    Ok(request)
}
impl Socket {
    pub fn connect(cookie: &str) -> Result<Self, Error> {
        let req = request(cookie)?;
        let start = Instant::now();
        let mut addresses = ("web.im.weibo.com", 443)
            .to_socket_addrs()
            .map_err(|_| Error::Transport)?;
        let stream = addresses
            .find_map(|addr| {
                let timeout = Duration::from_secs(60).checked_sub(start.elapsed())?;
                TcpStream::connect_timeout(&addr, timeout.min(Duration::from_secs(15))).ok()
            })
            .ok_or(Error::Transport)?;
        stream
            .set_read_timeout(Some(Duration::from_secs(60)))
            .map_err(|_| Error::Transport)?;
        stream
            .set_write_timeout(Some(Duration::from_secs(60)))
            .map_err(|_| Error::Transport)?;
        let (ws, _) = tungstenite::client_tls(req, stream).map_err(|_| Error::Handshake)?;
        Ok(Self(ws))
    }
    pub fn timeout(&self, secs: u64) -> Result<(), Error> {
        match self.0.get_ref() {
            MaybeTlsStream::NativeTls(tls) => tls
                .get_ref()
                .set_read_timeout(Some(Duration::from_secs(secs)))
                .map_err(|_| Error::Transport),
            _ => Err(Error::Transport),
        }
    }
    pub fn send(&mut self, data: String) -> Result<(), Error> {
        self.0
            .send(Message::Text(data.into()))
            .map_err(|_| Error::Closed)
    }
    pub fn receive(&mut self) -> Result<Vec<u8>, Error> {
        loop {
            match self.0.read() {
                Ok(Message::Text(text)) => return Ok(text.as_bytes().to_vec()),
                Ok(Message::Binary(data)) => return Ok(data.to_vec()),
                Ok(Message::Close(_)) => return Err(Error::Closed),
                Ok(Message::Ping(_)) => self.0.flush().map_err(|_| Error::Closed)?,
                Ok(_) => continue,
                Err(tungstenite::Error::Io(e))
                    if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) =>
                {
                    return Err(Error::Timeout)
                }
                Err(_) => return Err(Error::Closed),
            }
        }
    }
    pub fn close(&mut self) {
        let _ = self.0.close(None);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_endpoint() {
        let r = request("SUB=fixture").unwrap();
        assert_eq!(r.uri().to_string(), ENDPOINT);
        assert!(r.headers()["cookie"].is_sensitive());
        assert_eq!(r.headers()["origin"], ORIGIN);
        assert!(request("x\r\nInjected: true").is_err());
    }
    #[test]
    fn loopback() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (peer, _) = listener.accept().unwrap();
            let mut ws = tungstenite::accept(peer).unwrap();
            assert_eq!(ws.read().unwrap().into_text().unwrap(), "hello");
            ws.send(Message::Ping(vec![42].into())).unwrap();
            ws.send(Message::Text("sample".into())).unwrap();
            assert!(matches!(ws.read().unwrap(), Message::Pong(_)));
            ws.close(None).unwrap();
        });
        let tcp = TcpStream::connect(addr).unwrap();
        tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let (ws, _) =
            tungstenite::client(format!("ws://{addr}/"), MaybeTlsStream::Plain(tcp)).unwrap();
        let mut socket = Socket(ws);
        socket.send("hello".to_string()).unwrap();
        assert_eq!(socket.receive().unwrap(), b"sample");
        assert_eq!(socket.receive(), Err(Error::Closed));
        server.join().unwrap();
    }
}
