return {
    "nvim-treesitter/nvim-treesitter",
    lazy = false,
    branch = "main",
    build = ":TSUpdate",
    dependencies = {
        {
            "nvim-treesitter/nvim-treesitter-context",
            opts = { max_lines = 3, min_window_height = 20 },
            keys = {
                {
                    "[c",
                    function()
                        if vim.wo.diff then
                            return "[c"
                        end
                        vim.schedule(function()
                            require("treesitter-context").go_to_context()
                        end)
                        return "<Ignore>"
                    end,
                    desc = "Jump to upper context",
                    expr = true,
                },
            },
        },
    },
    init = function()
        vim.api.nvim_create_autocmd("User", {
            pattern = "TSUpdate",
            callback = function()
                require("nvim-treesitter.parsers").blood = {
                    install_info = {
                        url = "https://github.com/anomalyco/tree-sitter-blood",
                        queries = "queries",
                    },
                }
            end,
        })
    end,
    config = function()
        require("config.treesitter").setup()
    end,
}
