//! Media kept in Cloudflare R2, through its S3 API. The media service puts attachments in a
//! buffer, and the core copies those that transcripts need out of it.
//!
//! Requests are signed with SigV4 by rusty-s3, with the content type and the `x-amz-meta-*`
//! headers among the signed headers, so R2 stores exactly what was signed.

use std::{fmt::Display, path::Path, time::Duration};

use base64::{Engine as _, prelude::BASE64_STANDARD as STANDARD};
use reqwest::{Response, StatusCode, header};
use rusty_s3::{
    Bucket, Credentials, S3Action, UrlStyle,
    actions::{DeleteObjects, GetObject, HeadObject, ObjectIdentifier, PutObject},
};
use sha2::{Digest as _, Sha256};
use url::Url;

use crate::environment;

/// How long a signed upload link works.
const SIGNATURE_LIFETIME: Duration = Duration::from_secs(15 * 60);

/// How long one upload may take.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// The most files one request can delete.
const DELETE_BATCH: usize = 1_000;

/// Names the rule that empties the buffer. The TypeScript version adds the same one.
const BUFFER_RULE: &str = "repaint-buffer-expiry";

/// A file in the bucket.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct StoredFile {
    pub size: i64,
    pub content_type: Option<String>,
    /// How large it was before it was shortened, when it was.
    pub original_size: Option<f64>,
    /// How much of a shortened video is left, in seconds.
    pub kept_seconds: Option<f64>,
    pub duration_seconds: Option<f64>,
}

/// Names a file that's kept for a day, in case a transcript needs it.
pub fn buffer_key(guild_id: impl Display, attachment_id: impl Display) -> String {
    format!("buffer/{guild_id}/{attachment_id}")
}

/// Names a file that transcripts use.
pub fn media_key(guild_id: impl Display, attachment_id: impl Display) -> String {
    format!("media/{guild_id}/{attachment_id}")
}

/// A bucket and the key to write to it.
#[derive(Clone)]
pub struct R2 {
    bucket: Bucket,
    credentials: Credentials,
    client: reqwest::Client,
}

impl R2 {
    /// Reads the bucket's settings: all four variables, or none to keep no media.
    ///
    /// # Errors
    ///
    /// Returns what to fix when only some are set, or one is wrong.
    pub fn from_environment() -> Result<Option<Self>, String> {
        let names = [
            "R2_ACCOUNT_ID",
            "R2_ACCESS_KEY_ID",
            "R2_SECRET_ACCESS_KEY",
            "R2_BUCKET",
        ];

        match names.map(environment::text) {
            [Some(account), Some(key), Some(secret), Some(bucket)] => {
                Self::new(&account, &key, &secret, &bucket).map(Some)
            }
            [None, None, None, None] => Ok(None),
            _ => Err(format!(
                "Set all of {} to keep transcripts' media, or none of them.",
                names.join(", ")
            )),
        }
    }

    /// Connects to a bucket in a Cloudflare account.
    ///
    /// # Errors
    ///
    /// Returns an error when the account ID or bucket name can't form a URL.
    pub fn new(
        account_id: &str,
        access_key_id: &str,
        secret_access_key: &str,
        bucket: &str,
    ) -> Result<Self, String> {
        let endpoint = Url::parse(&format!("https://{account_id}.r2.cloudflarestorage.com"))
            .map_err(|error| format!("the R2 account ID doesn't form a URL: {error}"))?;
        let bucket = Bucket::new(
            endpoint,
            UrlStyle::Path,
            bucket.to_owned(),
            "auto".to_owned(),
        )
        .map_err(|error| format!("the R2 bucket name is invalid: {error}"))?;

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(UPLOAD_TIMEOUT)
            .build()
            .map_err(|error| error.to_string())?;

        Ok(Self {
            bucket,
            credentials: Credentials::new(access_key_id, secret_access_key),
            client,
        })
    }

    /// Signs an upload, returning the link and the headers that must be sent with it.
    pub fn sign_put(
        &self,
        key: &str,
        content_type: &str,
        meta: &[(&str, String)],
    ) -> (Url, Vec<(String, String)>) {
        let mut headers = vec![("content-type".to_owned(), content_type.to_owned())];
        headers.extend(
            meta.iter()
                .map(|(name, value)| (format!("x-amz-meta-{name}"), value.clone())),
        );

        let mut action = PutObject::new(&self.bucket, Some(&self.credentials), key);
        for (name, value) in &headers {
            action.headers_mut().insert(name.as_str(), value.as_str());
        }

        (action.sign(SIGNATURE_LIFETIME), headers)
    }

    /// Uploads a file.
    ///
    /// # Errors
    ///
    /// Returns an error when the file can't be read or R2 refuses it. The error never includes the
    /// signed link.
    pub async fn put_file(
        &self,
        key: &str,
        path: &Path,
        content_type: &str,
        meta: &[(&str, String)],
    ) -> Result<(), String> {
        let (url, headers) = self.sign_put(key, content_type, meta);
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|error| error.to_string())?;
        let length = file
            .metadata()
            .await
            .map_err(|error| error.to_string())?
            .len();
        let mut request = self.client.put(url).header(header::CONTENT_LENGTH, length);

        for (name, value) in headers {
            request = request.header(name, value);
        }

        let request = request.body(reqwest::Body::from(file));

        accept(send(request).await?).map(drop)
    }

    /// Looks at a file, or returns none when it isn't there.
    ///
    /// # Errors
    ///
    /// Returns an error when R2 can't be asked.
    pub async fn head(&self, key: &str) -> Result<Option<StoredFile>, String> {
        let url = HeadObject::new(&self.bucket, Some(&self.credentials), key);
        let response = send(self.client.head(url.sign(SIGNATURE_LIFETIME))).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }

        let response = accept(response)?;
        let header = |name: &str| response.headers().get(name)?.to_str().ok();
        let number = |name| {
            let number = header(name)?.parse::<f64>().ok();
            number.filter(|number| number.is_finite() && *number >= 0.0)
        };

        Ok(Some(StoredFile {
            size: number("content-length").unwrap_or_default() as i64,
            content_type: header("content-type").map(str::to_owned),
            original_size: number("x-amz-meta-original-size"),
            kept_seconds: number("x-amz-meta-kept-seconds"),
            duration_seconds: number("x-amz-meta-duration-seconds"),
        }))
    }

    /// Copies a file within the bucket.
    ///
    /// # Errors
    ///
    /// Returns an error when R2 refuses it, as when the file isn't there.
    pub async fn copy(&self, from: &str, to: &str) -> Result<(), String> {
        const SOURCE: &str = "x-amz-copy-source";
        // Keys are only letters, digits and slashes, so there's nothing to escape.
        let source = format!("{}/{from}", self.bucket.name());
        let mut action = PutObject::new(&self.bucket, Some(&self.credentials), to);
        action.headers_mut().insert(SOURCE, source.as_str());
        let url = action.sign(SIGNATURE_LIFETIME);
        let response = send(self.client.put(url).header(SOURCE, &source)).await?;

        // A copy can still fail once it was accepted, which the answer then says.
        let answer = accept(response)?
            .text()
            .await
            .map_err(|error| error.without_url().to_string())?;
        if answer.contains("<Error>") {
            return Err("R2 couldn't finish the copy".to_owned());
        }

        Ok(())
    }

    /// Deletes files. Those that aren't there are fine.
    ///
    /// # Errors
    ///
    /// Returns an error when R2 refuses it. Some may be gone by then.
    pub async fn delete(&self, keys: &[String]) -> Result<(), String> {
        for keys in keys.chunks(DELETE_BATCH) {
            let objects: Vec<_> = keys.iter().cloned().map(ObjectIdentifier::new).collect();
            let mut action =
                DeleteObjects::new(&self.bucket, Some(&self.credentials), objects.iter());
            action.set_quiet(true);
            let url = action.sign(SIGNATURE_LIFETIME);
            let (body, md5) = action.body_with_md5();
            let request = self.client.post(url).header("content-md5", md5).body(body);
            accept(send(request).await?)?;
        }

        Ok(())
    }

    /// Has R2 delete what's in the buffer after a day, unless it already does.
    ///
    /// # Errors
    ///
    /// Returns an error when R2 can't be asked or refuses it.
    pub async fn expire_buffer(&self) -> Result<(), String> {
        let mut action = GetObject::new(&self.bucket, Some(&self.credentials), "");
        action.query_mut().insert("lifecycle", "");
        let response = send(self.client.get(action.sign(SIGNATURE_LIFETIME))).await?;
        let current = if response.status() == StatusCode::NOT_FOUND {
            String::new()
        } else {
            let text = accept(response)?.text().await;
            text.map_err(|error| error.without_url().to_string())?
        };
        let Some(rules) = with_buffer_rule(&current) else {
            return Ok(());
        };

        let checksum = STANDARD.encode(Sha256::digest(&rules));
        let mut action = PutObject::new(&self.bucket, Some(&self.credentials), "");
        action.query_mut().insert("lifecycle", "");
        const CHECKSUM: &str = "x-amz-checksum-sha256";
        action.headers_mut().insert(CHECKSUM, checksum.as_str());
        let url = action.sign(SIGNATURE_LIFETIME);
        let request = self.client.put(url).header(CHECKSUM, &checksum).body(rules);

        accept(send(request).await?).map(drop)
    }
}

/// Adds the rule that empties the buffer to a bucket's rules, or returns none when it's there.
fn with_buffer_rule(current: &str) -> Option<String> {
    const END: &str = "</LifecycleConfiguration>";
    if current.contains(BUFFER_RULE) {
        return None;
    }

    let rule = format!(
        "<Rule><ID>{BUFFER_RULE}</ID><Status>Enabled</Status>\
         <Filter><Prefix>buffer/</Prefix></Filter>\
         <Expiration><Days>1</Days></Expiration></Rule>"
    );
    let rules = match current.rsplit_once(END) {
        Some((rules, _)) => format!("{rules}{rule}{END}"),
        None => format!(
            "<LifecycleConfiguration xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">{rule}{END}"
        ),
    };

    Some(rules)
}

/// Sends a request. Errors never include the signed link.
async fn send(request: reqwest::RequestBuilder) -> Result<Response, String> {
    let sent = request.send().await;
    sent.map_err(|error| error.without_url().to_string())
}

fn accept(response: Response) -> Result<Response, String> {
    let status = response.status();
    if status.is_success() {
        Ok(response)
    } else {
        Err(format!("R2 answered with status {status}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_buckets_other_rules() {
        let new = with_buffer_rule("").unwrap();
        assert!(new.starts_with("<LifecycleConfiguration "), "{new}");
        assert_eq!(with_buffer_rule(&new), None);

        let theirs = "<LifecycleConfiguration><Rule><ID>x</ID></Rule></LifecycleConfiguration>";
        let both = with_buffer_rule(theirs).unwrap();
        assert!(both.contains("<ID>x</ID>") && both.contains(BUFFER_RULE));
        assert_eq!(both.matches("</LifecycleConfiguration>").count(), 1);
    }

    #[test]
    fn r2_signs_meta_headers() {
        let r2 = R2::new("account", "key", "secret", "bucket").unwrap();

        let (url, headers) = r2.sign_put(
            "buffer/1/2",
            "video/mp4",
            &[("original-size", "300".to_owned())],
        );
        let signed = url
            .query_pairs()
            .find(|(name, _)| name == "X-Amz-SignedHeaders")
            .map(|(_, value)| value.into_owned())
            .unwrap();

        assert_eq!(url.path(), "/bucket/buffer/1/2");
        assert!(signed.contains("content-type"), "{signed}");
        assert!(signed.contains("x-amz-meta-original-size"), "{signed}");
        assert!(headers.contains(&("x-amz-meta-original-size".to_owned(), "300".to_owned())));
        assert!(headers.contains(&("content-type".to_owned(), "video/mp4".to_owned())));
    }
}
