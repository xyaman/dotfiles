vim.filetype.add({
    extension = {
        blood = "blood",
    },
})

vim.api.nvim_create_autocmd("FileType", {
    pattern = "blood",
    callback = function()
        vim.bo.commentstring = "// %s"
    end,
})
