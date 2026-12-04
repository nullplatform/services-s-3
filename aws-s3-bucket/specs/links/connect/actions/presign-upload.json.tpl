{
  "name": "Presign upload",
  "slug": "presign-upload",
  "type": "custom",
  "annotations": {},
  "retryable": false,
  "parallelize": true,
  "execution": {
    "mode": "ephemeral",
    "timeout_ms": 15000
  },
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "key",
        "size"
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
