//! Uploads to Cloudflare R2 through its S3 API.
//!
//! Requests are signed with SigV4 by rusty-s3, with the content type and the `x-amz-meta-*`
//! headers among the signed headers, so R2 stores exactly what was signed.

use std::{path::Path, time::Duration};

use reqwest::header;
use rusty_s3::{Bucket, Credentials, S3Action, UrlStyle, actions::PutObject};
use url::Url;

/// How long a signed upload link works.
const SIGNATURE_LIFETIME: Duration = Duration::from_secs(15 * 60);

/// How long one upload may take.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// A bucket and the key to write to it.
#[derive(Clone)]
pub struct R2 {
    bucket: Bucket,
    credentials: Credentials,
    client: reqwest::Client,
}

impl R2 {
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

        let response = request
            .body(reqwest::Body::from(file))
            .send()
            .await
            .map_err(|error| error.without_url().to_string())?;

        if response.status().is_success() {
            Ok(())
        } else {
            Err(format!("R2 answered with status {}", response.status()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
