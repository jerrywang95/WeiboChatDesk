//! CometD state machine. Network I/O is driven by the host so the same transitions
//! can run against recorded frames and against a verified TLS transport.
use serde_json::{json, Value};

pub struct Comet {
    uid: String,
    client: String,
    seq: u64,
    connected: bool,
}
impl Comet {
    pub fn new(uid: String) -> Self {
        Self {
            uid,
            client: String::new(),
            seq: 0,
            connected: false,
        }
    }
    fn next(&mut self) -> String {
        self.seq += 1;
        self.seq.to_string()
    }
    pub fn handshake(&mut self) -> Value {
        self.connected = false;
        self.client.clear();
        json!([{"id":self.next(),"version":"1.0","minimumVersion":"1.0",
        "channel":"/meta/handshake","supportedConnectionTypes":["websocket","long-polling","callback-polling"],
        "advice":{"timeout":60000,"interval":0}}])
    }
    pub fn bind(&mut self, reply: &Value, sid: &str) -> Option<Value> {
        if reply["successful"] != true {
            return None;
        }
        let client = reply["clientId"].as_str().filter(|s| !s.is_empty())?;
        self.client = client.to_owned();
        let subscribe = json!([{"id":self.next(),"channel":"/meta/subscribe","clientId":client,"subscription":format!("/im/{}",self.uid)}]);
        let mut connect = self.connect();
        connect[0]["advice"] = json!({"timeout":0});
        Some(
            json!({"client":client,"reports":[{"sid":sid,"type":1,"browser":"chrome","browser_ver":"131.0.0.0","screen":"1920x1080","os":"Win10","source_from":""},
          {"sid":sid,"type":3,"client_id":client,"client_id_old":""}],"subscribe":subscribe,"connect":connect}),
        )
    }
    fn connect(&mut self) -> Value {
        json!([{"id":self.next(),"channel":"/meta/connect","connectionType":"websocket","clientId":self.client}])
    }
    pub fn receive(&mut self, raw: &[u8]) -> Vec<Value> {
        let Ok(frame) = serde_json::from_slice::<Value>(raw) else {
            return vec![];
        };
        let frames = match frame {
            Value::Array(a) => a,
            v => vec![v],
        };
        let mut events = Vec::new();
        if self.client.is_empty() {
            return events;
        }
        for mut msg in frames {
            let ok = msg["successful"] == true;
            match msg["channel"].as_str().unwrap_or_default() {
                "/meta/connect" if ok => {
                    if !self.connected {
                        events.push(json!({"type":"connected"}));
                        self.connected = true;
                    }
                    events.push(json!({"type":"write","body":self.connect()}));
                }
                "/meta/connect" => {
                    if msg["advice"]["reconnect"] == "handshake"
                        || msg["error"]
                            .as_str()
                            .unwrap_or_default()
                            .contains("Unknown client")
                    {
                        events.push(json!({"type":"reconnect","reason":"connect rejected"}));
                        break;
                    }
                    events.push(json!({"type":"retry","body":self.connect()}));
                }
                "/meta/subscribe" if ok => events.push(json!({"type":"subscribed"})),
                "/meta/subscribe" => {
                    events.push(json!({"type":"reconnect","reason":"subscribe denied"}));
                    break;
                }
                channel
                    if channel == format!("/im/{}", self.uid)
                        && msg["data"]["type"] == "groupchat" =>
                {
                    events.push(json!({"type":"push","data":msg["data"].take()}));
                }
                _ => (),
            }
        }
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replay() {
        let mut c = Comet::new("123".into());
        assert_eq!(c.handshake()[0]["id"], "1");
        assert!(c.bind(&json!({"successful":false}), "s").is_none());
        let b = c
            .bind(&json!({"successful":true,"clientId":"c"}), "s")
            .unwrap();
        assert_eq!(b["reports"][1]["client_id"], "c");
        assert_eq!(b["subscribe"][0]["subscription"], "/im/123");
        assert_eq!(b["connect"][0]["advice"]["timeout"], 0);
        let events=c.receive(br#"[{"channel":"/meta/subscribe","successful":true},{"channel":"/meta/connect","successful":true},{"channel":"/im/456","data":{"type":"groupchat"}},{"channel":"/im/123","data":{"type":"groupchat","mid":9007199254740993}}]"#);
        assert_eq!(events.len(), 4);
        assert_eq!(events[1]["type"], "connected");
        assert_eq!(events[2]["body"][0]["id"], "4");
        assert_eq!(events[3]["data"]["mid"], 9007199254740993u64);
        assert_eq!(
            c.receive(br#"{"channel":"/meta/connect","successful":true}"#)
                .len(),
            1
        );
        assert_eq!(
            c.receive(br#"{"channel":"/meta/connect","successful":false}"#)[0]["type"],
            "retry"
        );
        assert_eq!(
            c.receive(br#"{"channel":"/meta/connect","advice":{"reconnect":"handshake"}}"#)[0]
                ["type"],
            "reconnect"
        );
        assert!(c.receive(b"broken").is_empty());
    }
}
