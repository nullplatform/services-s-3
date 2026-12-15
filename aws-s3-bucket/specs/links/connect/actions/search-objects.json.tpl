{
  "name": "Search objects",
  "slug": "search-objects",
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
        "query",
        "reply_key"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/prefix"
          },
          {
            "type": "Control",
            "scope": "#/properties/query"
          },
          {
            "type": "Control",
            "scope": "#/properties/token"
          },
          {
            "type": "Control",
            "scope": "#/properties/limit"
          }
        ]
      },
      "properties": {
        "prefix": {
          "type": "string",
          "title": "Prefix",
          "maxLength": 1024,
          "description": "Relative folder prefix, inside the link's path prefix. Absent: the link's root.",
          "pattern": "^[^/]"
        },
        "query": {
          "type": "string",
          "title": "Query",
          "minLength": 1,
          "maxLength": 128
        },
        "token": {
          "type": "string",
          "title": "Resume after key",
          "maxLength": 1024
        },
        "limit": {
          "type": "integer",
          "title": "Limit",
          "minimum": 1,
          "maximum": 1000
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
