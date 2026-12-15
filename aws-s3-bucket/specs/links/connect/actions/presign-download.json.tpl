{
  "name": "Presign download",
  "slug": "presign-download",
  "type": "custom",
  "annotations": {
    "execution": "ephemeral",
    "timeout_ms": 20000
  },
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "key",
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
            "scope": "#/properties/disposition"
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
        "disposition": {
          "type": "string",
          "title": "Disposition",
          "enum": [
            "attachment",
            "inline"
          ],
          "description": "attachment (the default) downloads; inline shows the file as plain text for about a minute."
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
    "schema": {},
    "values": {}
  }
}
