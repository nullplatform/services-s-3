{
  "name": "Presign download",
  "slug": "presign-download",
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
        "key"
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
