use super::super::{execution, research, workflow_artifacts, workflow_image};
use super::*;
use std::fmt;

pub(super) const USE_CASE: &str = "image.vision.local";
pub(super) const UNSUPPORTED: &str = "local_vision_model_unsupported";
pub(super) const PROJECTOR_UNAVAILABLE: &str = "local_vision_projector_unavailable";
pub(super) const RESOURCES_UNAVAILABLE: &str = "local_vision_resources_unavailable";
pub(super) const RUNTIME_UNAVAILABLE: &str = "local_vision_runtime_unavailable";
pub(super) const IMAGE_LIMIT: usize = workflow_artifacts::MAX_ARTIFACT_BYTES;
const MAX_PROJECTOR_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_LONG_EDGE: u32 = 1536;
const MAX_ENCODED_PNG_BYTES: usize = 6 * 1024 * 1024;

pub(super) fn error_code(error: &str) -> &str {
    match error {
        UNSUPPORTED
        | PROJECTOR_UNAVAILABLE
        | RESOURCES_UNAVAILABLE
        | RUNTIME_UNAVAILABLE
        | "local_vision_scope_required"
        | "local_vision_scope_changed"
        | "local_vision_chat_required"
        | "local_vision_image_size_exceeded"
        | "workflow_image_invalid"
        | "workflow_image_png_required"
        | "workflow_image_pixel_budget_exceeded"
        | "workflow_artifact_unavailable"
        | "workflow_artifact_scope_changed"
        | "workflow_artifact_integrity_failed"
        | "execution_scope_changed" => error,
        "execution_scope_not_registered" | "execution_scope_revoked_or_changed" => {
            "execution_scope_changed"
        }
        "runtime_gpu_capacity_unavailable" | "runtime_startup_ram_pressure" => {
            RESOURCES_UNAVAILABLE
        }
        _ => RUNTIME_UNAVAILABLE,
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct VisionProfile {
    pub projector: Projector,
    pub min_available_ram_bytes: u64,
    pub max_image_tokens: u32,
    pub evaluation_report_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Projector {
    pub url: String,
    pub sha256: String,
    pub size_bytes: u64,
}

impl VisionProfile {
    pub(super) fn validate(&self) -> Result<(), String> {
        let url = reqwest::Url::parse(&self.projector.url)
            .map_err(|_| "Local vision projector URL is invalid.")?;
        if self.projector.url.len() > 2048
            || url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || !valid_hash(&self.projector.sha256)
            || !(1..=MAX_PROJECTOR_BYTES).contains(&self.projector.size_bytes)
            || !(self.projector.size_bytes..=32 * 1024 * 1024 * 1024)
                .contains(&self.min_available_ram_bytes)
            || !(128..=2048).contains(&self.max_image_tokens)
            || !valid_hash(&self.evaluation_report_hash)
        {
            return Err("Local vision profile metadata is invalid.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct VisionRequest {
    execution: execution::ExecutionPermit,
    source: Source,
}

impl fmt::Debug for VisionRequest {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("VisionRequest").finish_non_exhaustive()
    }
}

#[derive(Clone, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Source {
    Artifact {
        scope: workflow_artifacts::WorkflowArtifactScope,
        artifact_id: String,
    },
    ChatImage {
        image_base64: String,
    },
}

pub(super) struct ImageLease {
    gate: execution::ExecutionLease,
    scope: Option<workflow_artifacts::WorkflowArtifactScope>,
}

impl ImageLease {
    pub(super) fn check(&self, app: &AppHandle) -> Result<(), String> {
        self.gate.check()?;
        if let Some(scope) = &self.scope {
            scope.check(app)?;
            research::check_scope_execution(app, scope, self.gate.permit())?;
        }
        Ok(())
    }
}

impl VisionRequest {
    pub(super) fn load(self, app: &AppHandle) -> Result<(ImageLease, String), String> {
        let owner = self
            .execution
            .scope
            .as_ref()
            .ok_or("local_vision_scope_required")?;
        let run = owner
            .run_id
            .as_deref()
            .ok_or("local_vision_scope_required")?;
        let gate = execution::admit(&self.execution, false)?;
        let (lease, image) = match self.source {
            Source::Artifact { scope, artifact_id } => {
                if self.execution.workflow_execution_id.is_none()
                    || owner.project_id != scope.project_id
                    || (scope.research_id.is_none() && run != scope.run_id)
                {
                    return Err("local_vision_scope_changed".into());
                }
                let lease = ImageLease {
                    gate,
                    scope: Some(scope),
                };
                let scope = lease.scope.as_ref().expect("artifact source has a scope");
                let (meta, data) =
                    workflow_artifacts::load(app, scope, &artifact_id, &|| lease.check(app))?;
                if meta.mime != "image/png" {
                    return Err("workflow_image_png_required".into());
                }
                (lease, data)
            }
            Source::ChatImage { image_base64 } => {
                if self.execution.workflow_execution_id.is_some() || owner.conversation_id.is_none()
                {
                    return Err("local_vision_chat_required".into());
                }
                if image_base64.is_empty() || image_base64.len() > IMAGE_LIMIT.div_ceil(3) * 4 {
                    return Err("local_vision_image_size_exceeded".into());
                }
                let data = base64::engine::general_purpose::STANDARD
                    .decode(image_base64)
                    .map_err(|_| "workflow_image_invalid")?;
                (ImageLease { gate, scope: None }, data)
            }
        };
        lease.check(app)?;
        let image_url = private_png_url(&image)?;
        lease.check(app)?;
        Ok((lease, image_url))
    }
}

fn private_png_url(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > IMAGE_LIMIT {
        return Err("local_vision_image_size_exceeded".into());
    }
    let image = match image::guess_format(bytes).map_err(|_| "workflow_image_invalid")? {
        image::ImageFormat::Png => image::DynamicImage::ImageRgba8(workflow_image::decode(bytes)?),
        image::ImageFormat::Jpeg => {
            let (width, height) = image::ImageReader::with_format(
                std::io::Cursor::new(bytes),
                image::ImageFormat::Jpeg,
            )
            .into_dimensions()
            .map_err(|_| "workflow_image_invalid")?;
            if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 16_000_000 {
                return Err("workflow_image_pixel_budget_exceeded".into());
            }
            image::load_from_memory_with_format(bytes, image::ImageFormat::Jpeg)
                .map_err(|_| "workflow_image_invalid")?
        }
        _ => return Err("workflow_image_invalid".into()),
    };
    // Re-encode pixels so PNG metadata and malformed trailing data cannot reach the runtime.
    let image = if image.width().max(image.height()) > MAX_LONG_EDGE {
        image.resize(
            MAX_LONG_EDGE,
            MAX_LONG_EDGE,
            image::imageops::FilterType::Triangle,
        )
    } else {
        image
    };
    let mut buffer = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut buffer, image::ImageFormat::Png)
        .map_err(|_| "workflow_image_invalid")?;
    let bytes = buffer.into_inner();
    if bytes.len() > MAX_ENCODED_PNG_BYTES {
        return Err("local_vision_image_size_exceeded".into());
    }
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

#[derive(Debug)]
pub(super) struct VerifiedProjector {
    pub path: PathBuf,
    pub file: File,
    pub max_image_tokens: u32,
}

pub(super) fn prepare_projector(
    app: &AppHandle,
    model: &ModelRelease,
    cancel: &AtomicBool,
) -> Result<VerifiedProjector, String> {
    let vision = model.vision.as_ref().ok_or(UNSUPPORTED)?;
    let path = install::ensure_projector(app, &vision.projector, cancel)?;
    let (guard, digest) =
        verified_artifact_guard(&path, cancel).map_err(|_| PROJECTOR_UNAVAILABLE)?;
    if digest != vision.projector.sha256
        || guard.metadata().map_err(|_| PROJECTOR_UNAVAILABLE)?.len() != vision.projector.size_bytes
    {
        return Err(PROJECTOR_UNAVAILABLE.into());
    }
    Ok(VerifiedProjector {
        path,
        file: guard,
        max_image_tokens: vision.max_image_tokens,
    })
}

pub(super) fn confirm(
    projector: &VerifiedProjector,
    runtime: &ManagedRuntime,
    model: &ModelRelease,
) -> Result<(), String> {
    let client = local_http_client(Duration::from_secs(3), Duration::from_secs(5))?;
    let response = local_network::send(
        client
            .get(format!("http://127.0.0.1:{}/props", runtime.port))
            .bearer_auth(&runtime.api_key),
    )
    .map_err(|_| RUNTIME_UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(RUNTIME_UNAVAILABLE.into());
    }
    let mut bytes = Vec::new();
    response
        .take(256 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| RUNTIME_UNAVAILABLE)?;
    let proof: Value = serde_json::from_slice(&bytes).map_err(|_| RUNTIME_UNAVAILABLE)?;
    let template_hash = proof["chat_template"]
        .as_str()
        .map(|template| sha256_bytes(template.as_bytes()));
    if bytes.len() > 256 * 1024
        || proof["modalities"]["vision"].as_bool() != Some(true)
        || template_hash.is_none()
        || template_hash != model.chat_template_hash
        || model
            .vision
            .as_ref()
            .is_none_or(|v| projector.max_image_tokens != v.max_image_tokens)
    {
        return Err(RUNTIME_UNAVAILABLE.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_input_reencodes_png_pixels_and_has_no_fetchable_path() {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(16, 8)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let data = private_png_url(bytes.get_ref()).unwrap();
        let b64 = data.strip_prefix("data:image/png;base64,").unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        assert_eq!(
            workflow_image::decode(&decoded).unwrap().dimensions(),
            (16, 8)
        );
        assert!(private_png_url(b"https://example.test/image.png").is_err());
        assert!(private_png_url(b"file:///private/anything.png").is_err());
    }

    #[test]
    fn chat_jpeg_is_converted_to_a_bounded_private_png() {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(1600, 800)
            .write_to(&mut bytes, image::ImageFormat::Jpeg)
            .unwrap();
        let uri = private_png_url(bytes.get_ref()).unwrap();
        let encoded = uri.strip_prefix("data:image/png;base64,").unwrap();
        let png = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .unwrap();
        assert_eq!(
            workflow_image::decode(&png).unwrap().dimensions(),
            (1536, 768)
        );
    }

    #[test]
    fn signed_vision_profile_bounds_projector_storage_and_memory() {
        let mut profile = VisionProfile {
            projector: Projector {
                url: "https://models.example.test/projector.gguf".into(),
                sha256: "a".repeat(64),
                size_bytes: 900_000_000,
            },
            min_available_ram_bytes: 4 * 1024 * 1024 * 1024,
            max_image_tokens: 512,
            evaluation_report_hash: "b".repeat(64),
        };
        assert!(profile.validate().is_ok());
        profile.projector.url = "https://user:secret@example.test/projector.gguf".into();
        assert!(profile.validate().is_err());
        profile.projector.url = "https://models.example.test/projector.gguf".into();
        profile.min_available_ram_bytes = 1;
        assert!(profile.validate().is_err());
    }
}
