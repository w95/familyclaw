;;; familyclaw.el --- Emacs interface for FamilyClaw AI assistant -*- lexical-binding: t -*-

;; Author: FamilyClaw
;; Version: 0.1.0
;; Package-Requires: ((emacs "27.1"))
;; Keywords: ai, assistant, chat
;;
;; Vanilla Emacs (init.el):
;;   (load-file "~/src/familyclaw/emacs/familyclaw.el")
;;   (global-set-key (kbd "C-c n c") #'familyclaw-chat)
;;   (global-set-key (kbd "C-c n o") #'familyclaw-org-send)
;;
;; Spacemacs (~/.spacemacs, in dotspacemacs/user-config):
;;   (load-file "~/src/familyclaw/emacs/familyclaw.el")
;;   (spacemacs/set-leader-keys "aNc" #'familyclaw-chat)
;;   (spacemacs/set-leader-keys "aNo" #'familyclaw-org-send)
;;
;; Doom Emacs (config.el):
;;   (load (expand-file-name "~/src/familyclaw/emacs/familyclaw.el"))
;;   (map! :leader
;;         :prefix ("N" . "FamilyClaw")
;;         :desc "Chat buffer" "c" #'familyclaw-chat
;;         :desc "Send org"    "o" #'familyclaw-org-send)
;;   ;; Evil users: teach evil about the C-c C-c send binding
;;   (after! evil
;;     (evil-define-key '(normal insert) familyclaw-chat-mode-map
;;       (kbd "C-c C-c") #'familyclaw-chat-send))

;;; Code:

(require 'cl-lib)
(require 'url)
(require 'json)
(require 'org)

;; ---------------------------------------------------------------------------
;; Customization

(defgroup familyclaw nil
  "FamilyClaw AI assistant interface."
  :group 'tools
  :prefix "familyclaw-")

(defcustom familyclaw-host "localhost"
  "Hostname where FamilyClaw is running."
  :type 'string
  :group 'familyclaw)

(defcustom familyclaw-port 8766
  "Port for the FamilyClaw Emacs channel HTTP server."
  :type 'integer
  :group 'familyclaw)

(defcustom familyclaw-auth-token nil
  "Bearer token for FamilyClaw authentication (matches EMACS_AUTH_TOKEN in .env).
Leave nil if EMACS_AUTH_TOKEN is not set."
  :type '(choice (const nil) string)
  :group 'familyclaw)

(defcustom familyclaw-poll-interval 1.5
  "Seconds between response polls when waiting for a reply."
  :type 'number
  :group 'familyclaw)

(defcustom familyclaw-agent-name "Andy"
  "Display name for the FamilyClaw agent (matches ASSISTANT_NAME in .env)."
  :type 'string
  :group 'familyclaw)

(defcustom familyclaw-convert-to-org t
  "When non-nil, convert agent responses to org-mode format.
Uses pandoc when available; falls back to regex substitutions."
  :type 'boolean
  :group 'familyclaw)

(defcustom familyclaw-timestamp-format "%H:%M"
  "Format string for timestamps shown next to agent replies in the chat buffer.
Passed to `format-time-string'.  Set to nil to suppress timestamps."
  :type '(choice (const nil) string)
  :group 'familyclaw)

;; ---------------------------------------------------------------------------
;; Formatting helpers

(defun familyclaw--to-org (text)
  "Convert TEXT (markdown or plain) to org-mode markup.
Tries pandoc -f gfm -t org when available; falls back to regex."
  (if (not familyclaw-convert-to-org)
      text
    (if (executable-find "pandoc")
        (with-temp-buffer
          (insert text)
          (let* ((coding-system-for-read 'utf-8)
                 (coding-system-for-write 'utf-8)
                 (exit (call-process-region
                        (point-min) (point-max)
                        "pandoc" t t nil "-f" "gfm" "-t" "org" "--wrap=none")))
            (if (zerop exit)
                (string-trim (buffer-string))
              text)))
      (familyclaw--md-to-org-regex text))))

;; NOTE: This function expects standard markdown as input (e.g. **bold**, *italic*).
;; Agents responding on this channel must output markdown, not org-mode syntax.
;; If the agent outputs org-mode directly, markers like *bold* will be incorrectly
;; re-converted to /bold/ by the italic rule.
(defun familyclaw--md-to-org-regex (text)
  "Lightweight markdown → org conversion using regexp substitutions."
  (let ((s text))
    ;; Fenced code blocks  ```lang\n…\n```  →  #+begin_src lang\n…\n#+end_src
    ;; (must run before inline-code to avoid mangling backticks)
    (setq s (replace-regexp-in-string
             "```\\([a-zA-Z0-9_-]*\\)\n\\(\\(?:.\\|\n\\)*?\\)```"
             (lambda (m)
               (let ((lang (match-string 1 m))
                     (body (match-string 2 m)))
                 (concat "#+begin_src " (if (string-empty-p lang) "text" lang)
                         "\n" body "#+end_src")))
             s t))
    ;; Bold **text** → *text*, italic *text* → /text/
    ;; Two-pass to prevent the italic regex from re-matching the bold result:
    ;; 1. Mark bold spans with a placeholder (control char \x01)
    (setq s (replace-regexp-in-string "\\*\\*\\(.+?\\)\\*\\*" "\x01\\1\x01" s))
    ;; 2. Convert remaining single-star spans to italic
    (setq s (replace-regexp-in-string "\\*\\(.+?\\)\\*" "/\\1/" s))
    ;; 3. Resolve bold placeholders to org bold markers
    (setq s (replace-regexp-in-string "\x01\\(.+?\\)\x01" "*\\1*" s))
    ;; Strikethrough  ~~text~~ → +text+
    (setq s (replace-regexp-in-string "~~\\(.+?\\)~~" "+\\1+" s))
    ;; Underline  __text__ → _text_
    (setq s (replace-regexp-in-string "__\\(.+?\\)__" "_\\1_" s))
    ;; Inline code  `code` → ~code~
    (setq s (replace-regexp-in-string "`\\([^`]+\\)`" "~\\1~" s))
    ;; ATX headings  ## …  →  ** …
    (setq s (replace-regexp-in-string
             "^\\(#+\\) "
             (lambda (m) (concat (make-string (length (match-string 1 m)) ?*) " "))
             s))
    ;; Links  [text](url) → [[url][text]]
    (setq s (replace-regexp-in-string
             "\\[\\([^]]+\\)\\](\\([^)]+\\))" "[[\\2][\\1]]" s))
    s))

(defun familyclaw--format-timestamp ()
  "Return a formatted timestamp string, or nil if disabled."
  (when familyclaw-timestamp-format
    (format-time-string familyclaw-timestamp-format)))

;; ---------------------------------------------------------------------------
;; Internal state

(defvar familyclaw--poll-timer nil
  "Timer used to poll for responses in the chat buffer.")

(defvar familyclaw--last-timestamp 0
  "Epoch ms of the most recently received message.")

(defvar familyclaw--pending nil
  "Non-nil while waiting for a response.")

(defvar-local familyclaw--thinking-dot-count 0
  "Dot cycle counter for the animated thinking indicator.")

(defvar-local familyclaw--input-beg nil
  "Marker for the start of the current user input area.")

;; ---------------------------------------------------------------------------
;; HTTP helpers

(defun familyclaw--url (path)
  "Return the full URL for PATH on the FamilyClaw server."
  (format "http://%s:%d%s" familyclaw-host familyclaw-port path))

(defun familyclaw--headers ()
  "Return alist of HTTP headers for FamilyClaw requests."
  (let ((hdrs '(("Content-Type" . "application/json"))))
    (when familyclaw-auth-token
      (push (cons "Authorization" (concat "Bearer " familyclaw-auth-token)) hdrs))
    hdrs))

(defun familyclaw--post (text callback)
  "POST TEXT to FamilyClaw and call CALLBACK with the response alist."
  (let* ((url-request-method "POST")
         (url-request-extra-headers (familyclaw--headers))
         (url-request-data (encode-coding-string
                            (json-encode `((text . ,text)))
                            'utf-8)))
    (url-retrieve
     (familyclaw--url "/api/message")
     (lambda (status)
       (if (plist-get status :error)
           (message "FamilyClaw: POST error %s" (plist-get status :error))
         (goto-char (point-min))
         (re-search-forward "\n\n" nil t)
         (let ((data (ignore-errors (json-read))))
           (funcall callback data))))
     nil t t)))

(defun familyclaw--poll (since callback)
  "GET messages newer than SINCE (epoch ms) and call CALLBACK with the list."
  (let* ((url-request-method "GET")
         (url-request-extra-headers (familyclaw--headers)))
    (url-retrieve
     (familyclaw--url (format "/api/messages?since=%d" since))
     (lambda (status)
       (unless (plist-get status :error)
         (goto-char (point-min))
         (re-search-forward "\n\n" nil t)
         (let* ((raw  (buffer-substring-no-properties (point) (point-max)))
                (body (decode-coding-string raw 'utf-8))
                (data (ignore-errors (json-read-from-string body)))
                (msgs (cdr (assq 'messages data))))
           (when msgs (funcall callback (append msgs nil))))))
     nil t t)))

;; ---------------------------------------------------------------------------
;; Chat buffer

(defvar familyclaw-chat-mode-map
  (let ((map (make-sparse-keymap)))
    (define-key map (kbd "RET")      #'newline)
    (define-key map (kbd "<return>") #'newline)
    (define-key map (kbd "C-c C-c") #'familyclaw-chat-send)
    map)
  "Keymap for `familyclaw-chat-mode'.")

(define-derived-mode familyclaw-chat-mode org-mode "FamilyClaw"
  "Major mode for the FamilyClaw chat buffer.
Derives from org-mode so that org markup (headings, bold, code blocks,
etc.) is fontified automatically.  RET and <return> insert plain newlines
for multi-line input; send with C-c C-c."
  (setq-local word-wrap t)
  (visual-line-mode 1)
  ;; Disable org features that conflict with a linear chat buffer
  (setq-local org-return-follows-link nil)
  (setq-local org-cycle-emulate-tab nil)
  ;; Ensure send binding beats org-mode's C-c C-c via the buffer-local map
  (local-set-key (kbd "C-c C-c") #'familyclaw-chat-send))

(defun familyclaw--advance-input-beg ()
  "Move `familyclaw--input-beg' to point-max in the chat buffer."
  (with-current-buffer (familyclaw--chat-buffer)
    (when familyclaw--input-beg (set-marker familyclaw--input-beg nil))
    (setq familyclaw--input-beg (copy-marker (point-max)))))

(defun familyclaw--chat-buffer ()
  "Return the FamilyClaw chat buffer, creating it if necessary."
  (or (get-buffer "*FamilyClaw*")
      (with-current-buffer (get-buffer-create "*FamilyClaw*")
        (familyclaw-chat-mode)
        (set-buffer-file-coding-system 'utf-8)
        (add-hook 'kill-buffer-hook #'familyclaw--stop-poll nil t)
        (familyclaw--insert-header)
        (setq familyclaw--input-beg (copy-marker (point-max)))
        (current-buffer))))

(defun familyclaw--insert-header ()
  "Insert the welcome header into the chat buffer."
  (let ((inhibit-read-only t))
    (insert (propertize
             (format "── FamilyClaw (%s) ──────────────────────────────\n\n"
                     familyclaw-agent-name)
             'face 'font-lock-comment-face))))

(defun familyclaw--chat-insert (speaker text)
  "Append SPEAKER: TEXT to the chat buffer."
  (with-current-buffer (familyclaw--chat-buffer)
    (let* ((inhibit-read-only t)
           (is-agent (not (string= speaker "You")))
           (display-text (if is-agent (familyclaw--to-org text) text))
           (ts (familyclaw--format-timestamp))
           (label (if ts (format "%s [%s]" speaker ts) speaker))
           (face  (if is-agent 'font-lock-string-face 'font-lock-keyword-face)))
      (goto-char (point-max))
      (insert (propertize (concat label ": ") 'face face))
      (insert display-text "\n\n")
      (goto-char (point-max))
      (when is-agent
        (familyclaw--advance-input-beg)))))

;;;###autoload
(defun familyclaw-chat ()
  "Open the FamilyClaw chat buffer."
  (interactive)
  (pop-to-buffer (familyclaw--chat-buffer))
  (goto-char (point-max)))

(defun familyclaw-chat-send ()
  "Send the accumulated input area as a message to FamilyClaw.
Use C-c C-c to send; RET inserts a plain newline for multi-line messages."
  (interactive)
  (when familyclaw--pending
    (message "FamilyClaw: waiting for previous response...")
    (cl-return-from familyclaw-chat-send))
  (let* ((beg (if (and familyclaw--input-beg (marker-buffer familyclaw--input-beg))
                  (marker-position familyclaw--input-beg)
                (line-beginning-position)))
         (text (string-trim (buffer-substring-no-properties beg (point-max)))))
    (when (string-empty-p text)
      (user-error "Nothing to send"))
    (let ((inhibit-read-only t))
      (delete-region beg (point-max)))
    (familyclaw--chat-insert "You" text)
    (familyclaw--advance-input-beg)
    (setq familyclaw--pending t)
    (familyclaw--post text
                    (lambda (data)
                      (when data
                        (setq familyclaw--last-timestamp
                              (or (cdr (assq 'timestamp data))
                                  familyclaw--last-timestamp))
                        (familyclaw--start-thinking)
                        (familyclaw--start-poll))))))

(defun familyclaw--start-poll ()
  "Start polling for new messages."
  (familyclaw--stop-poll)
  (setq familyclaw--poll-timer
        (run-with-timer familyclaw-poll-interval familyclaw-poll-interval
                        #'familyclaw--poll-tick)))

(defun familyclaw--stop-poll ()
  "Stop the polling timer."
  (when familyclaw--poll-timer
    (cancel-timer familyclaw--poll-timer)
    (setq familyclaw--poll-timer nil)))

(defun familyclaw--start-thinking ()
  "Insert an animated thinking indicator at the end of the chat buffer."
  (with-current-buffer (familyclaw--chat-buffer)
    (let ((inhibit-read-only t))
      (goto-char (point-max))
      (setq familyclaw--thinking-dot-count 1)
      (insert (propertize (format "%s: .\n\n" familyclaw-agent-name)
                          'familyclaw-thinking t
                          'face 'font-lock-string-face)))))

(defun familyclaw--tick-thinking ()
  "Advance the dot animation in the thinking indicator."
  (let ((buf (get-buffer "*FamilyClaw*")))
    (when buf
      (with-current-buffer buf
        (when familyclaw--pending
          (let* ((inhibit-read-only t)
                 (pos (text-property-any (point-min) (point-max)
                                         'familyclaw-thinking t)))
            (when pos
              (let* ((end (or (next-single-property-change
                               pos 'familyclaw-thinking) (point-max)))
                     (n (1+ (mod familyclaw--thinking-dot-count 3))))
                (setq familyclaw--thinking-dot-count n)
                (delete-region pos end)
                (save-excursion
                  (goto-char pos)
                  (insert (propertize
                           (format "%s: %s\n\n" familyclaw-agent-name
                                   (make-string n ?.))
                           'familyclaw-thinking t
                           'face 'font-lock-string-face)))))))))))

(defun familyclaw--clear-thinking ()
  "Remove the thinking indicator from the chat buffer."
  (let ((buf (get-buffer "*FamilyClaw*")))
    (when buf
      (with-current-buffer buf
        (let* ((inhibit-read-only t)
               (pos (text-property-any (point-min) (point-max)
                                       'familyclaw-thinking t)))
          (when pos
            (delete-region pos (or (next-single-property-change
                                    pos 'familyclaw-thinking) (point-max)))))))))

(defun familyclaw--poll-tick ()
  "Poll for new messages and insert them into the chat buffer."
  (familyclaw--tick-thinking)
  (familyclaw--poll
   familyclaw--last-timestamp
   (lambda (msgs)
     (dolist (msg msgs)
       (let ((text (cdr (assq 'text msg)))
             (ts   (cdr (assq 'timestamp msg))))
         (when (and text (> ts familyclaw--last-timestamp))
           (setq familyclaw--last-timestamp ts)
           (familyclaw--clear-thinking)
           (familyclaw--chat-insert familyclaw-agent-name text))))
     (when msgs
       (setq familyclaw--pending nil)
       (familyclaw--stop-poll)))))

;; ---------------------------------------------------------------------------
;; Org integration

;;;###autoload
(defun familyclaw-org-send ()
  "Send the current org subtree to FamilyClaw and insert the response as a child.

If a region is active, send the region text instead."
  (interactive)
  (unless (derived-mode-p 'org-mode)
    (user-error "Not in an org-mode buffer"))
  (let ((text (if (use-region-p)
                  (buffer-substring-no-properties (region-beginning) (region-end))
                (familyclaw--org-subtree-text))))
    (when (string-empty-p (string-trim text))
      (user-error "Nothing to send"))
    (message "FamilyClaw: sending to %s..." familyclaw-agent-name)
    (let ((marker (point-marker))
          (buf    (current-buffer)))
      (familyclaw--post
       text
       (lambda (data)
         (let* ((ts (or (cdr (assq 'timestamp data)) (familyclaw--now-ms)))
                (level (with-current-buffer buf
                         (save-excursion (goto-char marker) (org-outline-level))))
                (ph (with-current-buffer buf
                      (save-excursion
                        (goto-char marker)
                        (familyclaw--org-insert-placeholder level)))))
           (familyclaw--poll-until-response
            ts
            (lambda (response)
              (with-current-buffer buf
                (save-excursion
                  (when (marker-buffer ph)
                    (let* ((inhibit-read-only t)
                           (beg (marker-position ph))
                           (end (save-excursion
                                  (goto-char (1+ beg))
                                  (org-next-visible-heading 1)
                                  (point))))
                      (delete-region beg end))
                    (set-marker ph nil))
                  (goto-char marker)
                  (familyclaw--org-insert-response response))))
            (lambda ()
              (message "FamilyClaw: timed out waiting for response")
              (when (marker-buffer ph)
                (with-current-buffer (marker-buffer ph)
                  (let* ((inhibit-read-only t)
                         (beg (marker-position ph))
                         (end (save-excursion
                                (goto-char (1+ beg))
                                (org-next-visible-heading 1)
                                (point))))
                    (delete-region beg end))
                  (set-marker ph nil)))))))))))

(defun familyclaw--org-insert-placeholder (level)
  "Insert a processing child heading at LEVEL+1 and return a marker at its start."
  (org-back-to-heading t)
  (org-end-of-subtree t t)
  (let ((beg (point)))
    (insert "\n" (make-string (1+ level) ?*) " "
            familyclaw-agent-name " [processing...]\n\n")
    (copy-marker beg)))

(defun familyclaw--org-subtree-text ()
  "Return the text of the org subtree at point (heading + body)."
  (org-with-wide-buffer
   (org-back-to-heading t)
   (let ((start (point))
         (end   (progn (org-end-of-subtree t t) (point))))
     (buffer-substring-no-properties start end))))

(defun familyclaw--org-insert-response (text)
  "Insert TEXT as a child org heading under the current subtree."
  (org-back-to-heading t)
  (let* ((level (org-outline-level))
         (child-stars (make-string (1+ level) ?*))
         (timestamp (format-time-string "[%Y-%m-%d %a %H:%M]"))
         (body (familyclaw--to-org text)))
    (org-end-of-subtree t t)
    (insert "\n" child-stars " " familyclaw-agent-name " " timestamp "\n"
            body "\n")))

(defun familyclaw--now-ms ()
  "Return current time as milliseconds since epoch."
  (let ((time (current-time)))
    (+ (* (+ (* (car time) 65536) (cadr time)) 1000)
       (/ (caddr time) 1000))))

(defun familyclaw--poll-until-response (since callback timeout-fn &optional attempts)
  "Poll until a message newer than SINCE arrives, then call CALLBACK.
Calls TIMEOUT-FN after 60 attempts (~90s)."
  (let ((n (or attempts 0)))
    (if (>= n 60)
        (funcall timeout-fn)
      (familyclaw--poll
       since
       (lambda (msgs)
         (let ((fresh (seq-filter (lambda (m) (> (cdr (assq 'timestamp m)) since))
                                  msgs)))
           (if fresh
               (let ((text (mapconcat (lambda (m) (cdr (assq 'text m)))
                                      fresh "\n")))
                 (funcall callback text))
             (run-with-timer familyclaw-poll-interval nil
                             #'familyclaw--poll-until-response
                             since callback timeout-fn (1+ n)))))))))

;; ---------------------------------------------------------------------------

(provide 'familyclaw)
;;; familyclaw.el ends here
