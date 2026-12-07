//! Web3 ID credential issuance for the Stubborn box office.
//!
//! A Web3 ID credential is a set of attribute values held by the holder, plus a
//! Pedersen commitment to each value. The issuer signs the commitments together
//! with the holder's public key and the CIS-4 registry address, so a verifier can
//! later check zero-knowledge proofs about the attributes against the issuer key
//! published in the registry, without ever seeing the raw values.
//!
//! This crate exposes two operations to JavaScript:
//!
//! * [`new_key`]: a fresh ed25519 key pair, used both for credential holders and
//!   for the issuer's commitment-signing key.
//! * [`sign_credential`]: commitment randomness plus the issuer signature for a
//!   given set of attribute values.

use std::collections::BTreeMap;

use anyhow::{anyhow, Context};
use concordium_base::{
    contracts_common::ContractAddress,
    id::{constants::ArCurve, types::GlobalContext},
    pedersen_commitment::Randomness,
    web3id::{CredentialHolderId, SignedCommitments, Web3IdAttribute},
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

/// Hex-encoded ed25519 key pair.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct KeyPair {
    /// 32-byte secret key, hex.
    pub secret: String,
    /// 32-byte public key, hex.
    pub public: String,
}

/// Input to [`sign_credential`].
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SignRequest {
    /// Cryptographic parameters of the chain, as returned by the node.
    pub global: GlobalContext<ArCurve>,
    /// Holder public key (hex), which is also the credential id in the registry.
    pub holder_id: CredentialHolderId,
    /// The CIS-4 registry the credential is registered in.
    pub registry: ContractAddress,
    /// Attribute values: strings, unsigned integers, or `{type:"date-time", timestamp}`.
    pub values: BTreeMap<String, Web3IdAttribute>,
    /// Issuer's commitment-signing secret key (hex, 32 bytes).
    pub issuer_key: String,
}

/// Output of [`sign_credential`]: what the holder needs, together with the
/// values, to produce presentations.
#[derive(Serialize, Debug)]
pub struct SignedCredential {
    /// Commitment randomness per attribute, hex.
    pub randomness: BTreeMap<String, Randomness<ArCurve>>,
    /// Issuer signature over the commitments, hex.
    pub signature: String,
}

/// Generates a fresh ed25519 key pair from the platform CSPRNG.
pub fn generate_key_pair() -> KeyPair {
    let signing = ed25519_dalek::SigningKey::generate(&mut rand::thread_rng());
    KeyPair {
        secret: hex::encode(signing.to_bytes()),
        public: hex::encode(signing.verifying_key().to_bytes()),
    }
}

fn parse_signing_key(secret_hex: &str) -> anyhow::Result<ed25519_dalek::SigningKey> {
    let bytes = hex::decode(secret_hex.trim()).context("issuer key is not valid hex")?;
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| anyhow!("issuer key must be 32 bytes"))?;
    Ok(ed25519_dalek::SigningKey::from_bytes(&bytes))
}

/// Draws fresh randomness for every attribute and signs the resulting
/// commitments for the given holder and registry.
pub fn sign(request: SignRequest) -> anyhow::Result<SignedCredential> {
    if request.values.is_empty() {
        return Err(anyhow!("a credential needs at least one attribute"));
    }
    let signer = parse_signing_key(&request.issuer_key)?;
    let mut rng = rand::thread_rng();
    let randomness: BTreeMap<String, Randomness<ArCurve>> = request
        .values
        .keys()
        .map(|name| (name.clone(), Randomness::generate(&mut rng)))
        .collect();
    let signed = SignedCommitments::from_secrets(
        &request.global,
        &request.values,
        &randomness,
        &request.holder_id,
        &signer,
        request.registry,
    )
    .ok_or_else(|| anyhow!("attribute and randomness sets do not line up"))?;
    Ok(SignedCredential {
        randomness,
        signature: hex::encode(signed.signature.to_bytes()),
    })
}

fn to_js_error(err: impl std::fmt::Display) -> JsError { JsError::new(&err.to_string()) }

/// Returns `{"secret": hex, "public": hex}` as a JSON string.
#[wasm_bindgen(js_name = newKey)]
pub fn new_key() -> Result<String, JsError> {
    serde_json::to_string(&generate_key_pair()).map_err(to_js_error)
}

/// Takes a JSON [`SignRequest`] and returns a JSON [`SignedCredential`].
#[wasm_bindgen(js_name = signCredential)]
pub fn sign_credential(request_json: &str) -> Result<String, JsError> {
    let request: SignRequest = serde_json::from_str(request_json)
        .map_err(|e| JsError::new(&format!("invalid credential request: {e}")))?;
    let signed = sign(request).map_err(to_js_error)?;
    serde_json::to_string(&signed).map_err(to_js_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use concordium_base::{common::Serial, web3id::COMMITMENT_SIGNATURE_DOMAIN_STRING};
    use ed25519_dalek::Verifier;

    #[test]
    fn signature_covers_holder_registry_and_commitments() {
        let global = GlobalContext::<ArCurve>::generate("stubborn test".into());
        let issuer = generate_key_pair();
        let holder = generate_key_pair();
        let request_json = serde_json::json!({
            "global": global,
            "holderId": holder.public,
            "registry": { "index": 7, "subindex": 0 },
            "values": {
                "fanId": "a1b2c3d4e5f6a7b8",
                "adult": 1,
                "memberSince": { "type": "date-time", "timestamp": "2026-12-07T10:00:00Z" }
            },
            "issuerKey": issuer.secret,
        })
        .to_string();
        let request: SignRequest = serde_json::from_str(&request_json).unwrap();
        let values = request.values.clone();
        let holder_id = request.holder_id;
        let registry = request.registry;
        let signed = sign(request).unwrap();

        // Rebuild the commitments and check the issuer signature independently.
        let cmm_key = &global.on_chain_commitment_key;
        let commitments: BTreeMap<_, _> = values
            .iter()
            .map(|(k, v)| {
                use concordium_base::id::types::Attribute;
                let value = concordium_base::pedersen_commitment::Value::<ArCurve>::new(
                    v.to_field_element(),
                );
                (k.clone(), cmm_key.hide(&value, &signed.randomness[k]))
            })
            .collect();
        let mut data = COMMITMENT_SIGNATURE_DOMAIN_STRING.to_vec();
        holder_id.serial(&mut data);
        registry.serial(&mut data);
        commitments.serial(&mut data);

        let public: [u8; 32] = hex::decode(&issuer.public).unwrap().try_into().unwrap();
        let public = ed25519_dalek::VerifyingKey::from_bytes(&public).unwrap();
        let signature: [u8; 64] = hex::decode(&signed.signature).unwrap().try_into().unwrap();
        public
            .verify(&data, &ed25519_dalek::Signature::from_bytes(&signature))
            .expect("issuer signature verifies");
        assert_eq!(signed.randomness.len(), 3);
    }

    #[test]
    fn rejects_bad_issuer_key() {
        let global = GlobalContext::<ArCurve>::generate("stubborn test".into());
        let holder = generate_key_pair();
        let request: SignRequest = serde_json::from_value(serde_json::json!({
            "global": global,
            "holderId": holder.public,
            "registry": { "index": 7, "subindex": 0 },
            "values": { "adult": 1 },
            "issuerKey": "00",
        }))
        .unwrap();
        assert!(sign(request).is_err());
    }
}
