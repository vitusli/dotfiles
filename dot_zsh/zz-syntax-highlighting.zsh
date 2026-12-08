# zsh-syntax-highlighting (must be sourced after all other plugins/widgets)
for _p in /opt/homebrew/share/zsh-syntax-highlighting /home/linuxbrew/.linuxbrew/share/zsh-syntax-highlighting; do
  [[ -f "$_p/zsh-syntax-highlighting.zsh" ]] && source "$_p/zsh-syntax-highlighting.zsh" && break
done
unset _p
