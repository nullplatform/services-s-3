{
  "name": "Presign upload",
  "slug": "presign-upload",
  "type": "custom",
  "annotations": {},
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "key",
        "size",
        "reply_key"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/key"
          },
          {
            "type": "Control",
            "scope": "#/properties/size"
          },
          {
            "type": "Control",
            "scope": "#/properties/content_type"
          }
        ]
      },
      "properties": {
        "key": {
          "type": "string",
          "title": "Key",
          "minLength": 1,
          "maxLength": 1024,
          "description": "Relative object key (no leading or trailing slash), inside the link's path prefix.",
          "pattern": "^[^/].*[^/]$|^[^/]$"
        },
        "size": {
          "type": "integer",
          "title": "Size in bytes",
          "minimum": 0
        },
        "content_type": {
          "type": "string",
          "title": "Content type",
          "maxLength": 127,
          "pattern": "^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}$"
        },
        "reply_key": {
          "type": "string",
          "title": "Reply key",
          "pattern": "^[A-Za-z0-9_-]{43}$",
          "description": "The X25519 public key (base64url, no padding) the S3 explorer made for this one action: the result is sealed to it. A public key, not a secret."
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "required": [],
      "additionalProperties": false,
      "properties": {
        "claim": {
          "type": "string",
          "title": "Claim",
          "description": "The worker run that took the action (a random id): only the run whose claim is still stored reports its result."
        },
        "sealed": {
          "type": "object",
          "title": "Sealed result",
          "description": "The result (or the error, with its details) encrypted to the reply_key of the browser tab that asked: X25519 + HKDF-SHA256 + AES-256-GCM, v1. Only that tab can open it.",
          "required": [
            "v",
            "epk",
            "iv",
            "ct"
          ],
          "additionalProperties": false,
          "properties": {
            "v": {
              "type": "integer",
              "const": 1
            },
            "epk": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{43}$"
            },
            "iv": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{16}$"
            },
            "ct": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]+$"
            }
          }
        },
        "error": {
          "type": "object",
          "title": "Error",
          "description": "Only the worker's code. The message and details are in the sealed result.",
          "required": [
            "code"
          ],
          "additionalProperties": false,
          "properties": {
            "code": {
              "type": "string"
            }
          }
        }
      }
    },
    "values": {}
  }
}
