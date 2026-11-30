{{- define "securedesk.securityContext" -}}
runAsNonRoot: true
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end -}}

{{- define "securedesk.appEnv" -}}
- configMapRef:
    name: {{ .Release.Name }}-config
- secretRef:
    name: {{ required "existingSecret is required" .Values.existingSecret }}
{{- end -}}
